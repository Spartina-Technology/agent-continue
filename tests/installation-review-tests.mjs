import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectInstallationReview as show } from '../bridge/bridge-events.mjs';
import { createStreamableHttpBridge } from '../bridge/streamable-http-server.mjs';
import { readOnlyMigrationDiff, reviewFromStatus } from '../bridge/windows-bridge-cli.mjs';

const now = Date.parse('2026-12-12T21:00:00.000Z');
const eligible = {
  observedAt: new Date(now).toISOString(), bridge:'observed', paused:false, version:'5.11.1',
  releases:{running:'selected', selected:{version:'5.11.1', bridge:'5.11.1', mcp:'5.11.1',
      declaresReadOnly:true, state:'files-verified', labels:'LabelsMatch'}},
  startupRegistered:null, profileComparison:null, workspace:{current:'read-only',startup:'read-only',requested:'matched'},
  clientReadSupported:true, nextStep:'verify-client-read',
};
const change = (name,value) => {
  const copy = structuredClone(eligible);
  const keys=name.split('.');
  const last=keys.pop();
  const o=keys.reduce((r,k)=>r[k],copy);
  if (value===undefined) delete o[last]; else o[last]=value;
  return copy;
};

test('view-only eligibility never claims a client receipt or restart',()=>{
  const view=show(eligible,now);
  assert.equal(view.action,'verify-client-read');
  assert.match(view.next,/仍缺/);
  assert.match(view.warnings.join(''),/未验证自然重启/);
  assert.equal(view.rows.length,3);
  assert.match(view.rows[2][1],/登记未知/);
});
test('read-only request warns about a writable installation even during a profile hold',()=>{
  const review={...eligible,nextStep:'review-profile',workspace:{
    current:'full-access',startup:'full-access',requested:'unrestricted',requireReadOnly:true}};
  assert.equal(show(review,now).action,'review-profile');
  assert.match(show(review,now).warnings.join(''),/已请求只读/);
  assert.match(show(review,now,'en').warnings.join(''),/will not overwrite/);
  assert.doesNotMatch(show(review,now+35001).warnings.join(''),/已请求只读/);
});
test('explicit binding conflicts override an inconsistent ready hint',()=>{
  for (const evidence of [{localBindingMatches:false},{bindingEvidence:'receipt-conflict'},
    {bindingEvidence:'profile-conflict'},{autoRecoveryHold:'profile_changed'}]) {
    const review = {...eligible,...evidence};
    assert.equal(show(review,now).action,'review-profile');
    assert.equal(show({...review,paused:true},now).action,'bridge-paused');
    assert.equal(show(review,now+35001).action,'refresh-observation');
    const drift = {...review,profileComparison:{recordsAgree:true,fileMatchesRuntime:true,
      startupEnabled:true,startupMatchesFile:false,startupMatchesRuntime:false}};
    assert.match(show(drift,now,'en').next,/account and official tunnel/);
  }
});
test('migration compares directory separately from build labels and never echoes paths',()=>{
  const root = 'private-directory';
  const current = {mode:'restricted',rootCount:1,matchesRequested:true};
  const disk = eligible.releases.selected;
  const releases = {selected:disk,previous:{...disk,labels:'LabelsDiffer'}};
  const migrationDiff = readOnlyMigrationDiff(releases,current,{...current,matchesRequested:false},[root]);
  assert.deepEqual(migrationDiff,{selected:'declared',previous:'label-conflict',
    currentDirectory:'matched',startupDirectory:'different'});
  const input = {...eligible,releases,migrationDiff,nextStep:'review-profile',
    workspace:{...eligible.workspace,requireReadOnly:true}};
  const view = show(input,now,'en');
  assert.equal(view.action,'review-profile');
  assert.match(view.warnings.join(' '),/labels disagree.*not both confirmed/);
  assert.doesNotMatch(JSON.stringify(view),/private-directory/);
  assert.doesNotMatch(show(input,now+35001,'en').warnings.join(' '),/labels disagree/);
  assert.equal(readOnlyMigrationDiff({},current,current,[]).previous,'unverified');
  assert.equal(readOnlyMigrationDiff({},current,current,[root,root]).currentDirectory,'single-root-required');
  assert.equal(readOnlyMigrationDiff({previous:{...disk,declaresReadOnly:false}},current,current,[root]).previous,'not-declared');
});
test('exact age boundaries',()=>{
  for (const [ms,expected] of [[-1,false],[0,true],[35000,true],[35001,false]]) {
    const r=show(eligible,now+ms);
    assert.equal(r.recent,expected);
    assert.equal(r.action==='verify-client-read',expected);
    if (!expected) assert.ok(r.rows.every(([,v])=>v==='未观测'));
  }
});
test('no stale, invalid, unobserved, or conflicting data admission',()=>{
  for (const s of [null,[],1,{},change('observedAt','2026-02-31T00:00:00.000Z'),
      change('bridge','unobserved'),change('profileComparison',{startupMatchesFile:false})])
    assert.notEqual(show(s,now).action,'verify-client-read');
});
test('legacy comparison remains readable but explicit registry uncertainty blocks admission',()=>{
  const legacy={recordsAgree:true,fileMatchesRuntime:true,startupMatchesFile:true,
    startupMatchesRuntime:true,startupEnabled:true};
  const action=p=>show(change('profileComparison',p),now).action;
  assert.equal(action(legacy),'verify-client-read');
  for (const fileMatchesRegistry of [false,null,'true'])
    assert.notEqual(action({...legacy,fileMatchesRegistry}),'verify-client-read');
});
test('pause dominates all other conditions',()=>{
  assert.equal(show({...eligible,nextStep:'review-profile',paused:true},now+40000).action,'bridge-paused');
  assert.equal(show({...eligible,nextStep:'bridge-paused'},now).action,'bridge-paused');
});
test('profile before build and scope, compare records not identities',()=>{
  const v=show({...eligible,nextStep:'review-profile',releases:{running:'previous'},
    workspace:{current:'full-access',startup:'full-access'},
    profileComparison:{recordsAgree:true,fileMatchesRuntime:false,startupMatchesRuntime:false,startupMatchesFile:false}},now);
  assert.equal(v.action,'review-profile');
  assert.match(v.rows[0][1],/上一份安装/);
  assert.equal(v.warnings.filter(x=>x.includes('不同')).length,3);
  assert.ok(!JSON.stringify(v).includes('三个账户'));
});
test('manual review catches isolated startup and runtime drift without a file hold', t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-review-records-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const alias='fixture-only';
  const status={security:{paused:false},tunnelMode:'openai',
    tunnelHealth:{profile:alias,checkedAt:Date.now(),ready:true,healthy:true}};
  const matching={recordsAgree:true,matchesRegistry:true,matchesRuntime:true};
  const held=reviewFromStatus(status,dir,[],'profile_changed',eligible.observedAt,()=>matching);
  assert.equal(held.autoRecoveryHold,'profile_changed');
  assert.match(show(held,now).warnings.join(''),/隧道自检前停止/);
  assert.match(show(held,now,'en').warnings.join(''),/before tunnel verification/);
  assert.doesNotMatch(show(held,now+35001).warnings.join(''),/隧道自检前停止/);
  const other={enabled:true,matchesFile:false,matchesRuntime:false};
  const review=record=>reviewFromStatus(status,dir,[],null,eligible.observedAt,name=>{
    assert.equal(name,alias);
    return record;
  });
  const drift=review({...matching,startup:{...other,private:alias}});
  assert.equal(drift.autoRecoveryHold,undefined);
  assert.equal(drift.nextStep,'review-profile');
  assert.deepEqual(drift.profileComparison,{recordsAgree:true,fileMatchesRegistry:true,fileMatchesRuntime:true,
    startupEnabled:true,startupMatchesFile:false,startupMatchesRuntime:false});
  assert.doesNotMatch(JSON.stringify(drift),/fixture-only|ac-review-records-/);
  assert.match(show(drift,now).next,/开机快照/);
  assert.match(show(drift,now,'en').next,/startup snapshot/);
  assert.doesNotMatch(show(drift,now+35001).next,/开机快照/);
  const runtime=review({recordsAgree:false,matchesRegistry:true,matchesRuntime:false});
  assert.equal(runtime.nextStep,'review-profile');
  assert.match(show(runtime,now).warnings.join(''),/登记的配置记录不一致/);
  assert.doesNotMatch(show(runtime,now).warnings.join(''),/配置登记表/);
  assert.equal(runtime.localBindingMatches,null);
  status.officialProfile={alias,tunnelId:'fixture-only-a'};
  assert.equal(review(matching).bindingEvidence,'legacy-receipt-unknown');
  status.oneClickConflict=false;
  assert.equal(review(matching).bindingEvidence,'no-receipt');
  status.oneClickConflict=true;
  assert.equal(review(matching).bindingEvidence,'receipt-conflict');
  assert.equal(review(matching).nextStep,'review-profile');
  delete status.oneClickConflict;
  status.oneClick={tunnelId:'fixture-only-b'};
  const mismatch=review(matching);
  assert.equal(mismatch.localBindingMatches,false);
  assert.equal(mismatch.nextStep,'review-profile');
  assert.doesNotMatch(JSON.stringify(mismatch),/fixture-only/);
  status.oneClick.tunnelId=status.officialProfile.tunnelId;
  assert.equal(review(matching).localBindingMatches,true);
  status.officialProfile.alias='fixture-only-other';
  assert.equal(review(matching).localBindingMatches,false);
  delete status.officialProfile;
  delete status.oneClick;
  const registry=review({recordsAgree:false,matchesRegistry:false,matchesRuntime:true});
  assert.match(show(registry,now).warnings.join(''),/配置登记表/);
  assert.match(show(registry,now,'en').warnings.join(''),/profile registry/);
  const changed=review({recordsAgree:true,matchesRegistry:false,matchesRuntime:false});
  assert.equal(show(changed,now).warnings.filter(x=>x.includes('不同')).length,1);
  assert.equal(review({...matching,startup:null}).nextStep,'review-profile');
  for (const startup of [undefined,{...other,enabled:false},
      {enabled:true,matchesFile:true,matchesRuntime:true}]) {
    const r=review({...matching,startup});
    assert.equal(r.nextStep,'review-upgrade');
    assert.doesNotMatch(show(r,now).warnings.join(''),/不同/);
  }
  assert.equal(review(null).nextStep,'review-upgrade');
  assert.deepEqual(fs.readdirSync(dir),[]);
});
test('review does not start a profile comparison on pause, ambiguity or stale status', t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-review-held-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for (const [code,change] of [
    ['bridge-paused',{security:{paused:true}}], ['official-not-selected',{tunnelMode:'local'}],
    ['check-pause',{paused:true}], ['resolve-ambiguity',{ambiguous:true}],
    ['refresh-observation',{checkedAt:1}], ['wait-for-poll',{pollRetrying:true}],
  ]) {
    const {security={paused:false},tunnelMode='openai',...health}=change;
    const status={security,tunnelMode,tunnelHealth:{profile:'fixture',checkedAt:Date.now(),...health}};
    const review=reviewFromStatus(status,dir,[],null,eligible.observedAt,assert.fail);
    assert.equal(review.nextStep,code);
    assert.equal(review.profileComparison,null);
  }
});
test('preserves each known blocker',()=>{
  for (const code of ['check-pause','check-tunnel','wait-for-poll','official-not-selected','review-upgrade',
    'resolve-ambiguity','context-changed','not-ready','review-workspace','review-profile','refresh-observation'])
    assert.equal(show({...eligible,nextStep:code}, now).action,code);
});
for (const k of ['paused','version','bridge','nextStep','clientReadSupported','workspace.current',
    'workspace.startup','workspace.requested','releases.running','releases.selected.declaresReadOnly',
    'releases.selected.bridge','releases.selected.mcp','releases.selected.version','releases.selected.labels',
    'releases.selected.state','observedAt']) test('require evidence for '+k,()=>{
  for (const v of [null,undefined,{},[],'unexpected',1]) assert.notEqual(show(change(k,v),now).action,'verify-client-read');
});
test('same labels do not make two versions or builds the same',()=>{
  for (const [k,v] of [['releases.running','previous'],['releases.selected.mcp','5.7.0'],
     ['releases.selected.labels','LabelsDiffer'],['releases.selected.declaresReadOnly',false]])
    assert.equal(show(change(k,v),now).action,'review-upgrade');
});
test('no target is distinct from mismatch',()=>{
  for (const [hint,re] of [['request-required',/尚未指定/],['mismatch',/不匹配/]]) {
    const view=show(change('workspace.requested',hint),now);
    assert.equal(view.action,'review-workspace');
    assert.match(view.warnings.join(''),re);
  }
});
test('long, unknown or inherited fields cannot reach the display',()=>{
  for (const s of ['__proto__','constructor','toString','diagnostic-must-not-display','5.11.1\nprivate']) {
    const source={...change('releases.selected.bridge',s),nextStep:s,version:s,extra:s,profileComparison:{alias:s}};
    const r=show(source,now);
    assert.equal(r.action,'not-ready');
    assert.ok(!JSON.stringify(r).includes(s));
  }
});
test('language and repeated reads do not modify the input',()=>{
  const before=JSON.stringify(eligible);
  for (const lang of ['en','zh','en','zh']) {
    const out=show(eligible,now,lang);
    assert.equal(out.rows[0][0],lang==='en'?'Running':'当前运行');
    assert.equal(JSON.stringify(eligible),before);
  }
});

test('existing JSON and opt-in text work when the Bridge is unavailable and never create files', t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-install-observe-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cli=fileURLToPath(new URL('../bridge/windows-bridge-cli.mjs',import.meta.url));
  const run=(...flags)=>{
    const out=spawnSync(process.execPath,[cli,'review-install','--data-dir',dir,...flags],
      {windowsHide:true,encoding:'utf8',timeout:8000});
    assert.equal(out.status,0,out.stderr);
    assert.equal(out.stdout.includes(dir),false);
    assert.doesNotMatch(out.stdout,/ac-install-observe-|127\.0\.0\.1/);
    return out.stdout;
  };
  for (const flags of [[],['--json'],['--json','--summary','zh']]) {
    const review=JSON.parse(run(...flags));
    assert.equal(review.nextStep,'check-local-bridge');
    assert.deepEqual(Object.keys(review).sort(),['bridge','nextStep','observedAt','releases']);
  }
  assert.match(run('--summary','zh'),/当前运行.*未观测[\s\S]+下一步：.*本机/);
  assert.match(run('--summary'),/Running.*not observed[\s\S]+Next: .*Bridge/);
  assert.deepEqual(fs.readdirSync(dir),[]);
});

test('operator-only installation report does not run on status, expose raw input, or create tasks', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-private-install-check-'));
  let checks=0, calls=0;
  const bridge=createStreamableHttpBridge({dataDir:dir,profileDir:dir,port:0,tunnelMode:'local',
    getInstallationReview(status,observedAt){
      checks++;
      assert.equal(status.operatorPin,undefined);
      assert.equal(status.staticBearerToken,undefined);
      if(checks===3) throw Error('no-raw-details');
      return {...eligible,observedAt,extra:'no-raw-details',alias:'no-raw-details',
        version:'no-raw-details',nextStep:'review-profile',profileComparison:{fileMatchesRuntime:false}};
    },
    getClientReadContext(){calls++;return {code:'not-ready'};}
  });
  t.after(async()=>{await bridge.stop();fs.rmSync(dir,{recursive:true,force:true});});
  const {port,localControlToken}=await bridge.start();
  const req=(pathname,headers={'X-Bridge-Local-Token':localControlToken},method='GET')=>
    fetch('http://127.0.0.1:'+port+pathname,{headers,method,redirect:'error'});
  const route='/api/installation-review';
  assert.equal((await req(route,{})).status,403);
  assert.equal((await req(route,{'X-Bridge-Local-Token':localControlToken,Origin:'https://example.com'})).status,403);
  assert.notEqual((await req(route,undefined,'POST')).status,200);
  await (await req('/api/status')).text();
  await (await req('/ui')).text();
  assert.equal(checks,0);
  const files=()=>fs.readdirSync(dir).sort().map(name=>[name,fs.statSync(path.join(dir,name)).mtimeMs]);
  const initial=files();
  for (let i=1;i<=2;i++) {
    const r=await req(route);
    assert.equal(r.status,200);
    assert.match(r.headers.get('cache-control'),/no-store/);
    const report=await r.json();
    assert.deepEqual(Object.keys(report).sort(),['en','zh']);
    assert.equal(report.en.action,'review-profile');
    assert.equal(report.en.observedAt,report.zh.observedAt);
    assert.match(report.zh.next,/核对/);
    assert.doesNotMatch(JSON.stringify(report),/no-raw-details|ac-private-install-check|operatorPin|staticBearerToken/);
    assert.equal(checks,i);
  }
  const failed=await req(route);
  assert.equal(failed.status,503);
  assert.doesNotMatch(await failed.text(),/no-raw-details/);
  assert.equal(calls,0);
  assert.deepEqual(files(),initial);
});
