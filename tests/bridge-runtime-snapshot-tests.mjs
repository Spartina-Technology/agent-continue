import './mcp-version-contract.test.mjs';
import { defaultStartupWorkspace, persistStartupConfig } from '../bridge/windows-bridge-cli.mjs';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { acquireSingleInstanceFence, REQUIRED_RELEASE_FILES, verifyImmutableReleaseDir } from '../bridge/release-manager.mjs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { createClientReadCheck } from '../bridge/bridge-events.mjs';
import { clientReadContext, clientReadNextStep, clientReadPreflightCode } from '../bridge/windows-bridge-cli.mjs';
import { createStreamableHttpBridge } from '../bridge/streamable-http-server.mjs';
import { createWindowsFullMcpRuntime } from '../native/desktop-commander/windows-full-mcp.mjs';

test('managed config alone keeps workspace visibility consistent between both discovery methods', async t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ac-visibility-')));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const work = fs.mkdtempSync(path.join(dir,'work-'));
  const managedConfig = path.join(dir,'bridge-config.json');
  const runtime = createWindowsFullMcpRuntime({managedConfig,env:{},homedir:dir,
    policyFilePath:path.join(dir,'bridge-policy.json')});
  const query = async method => (await runtime.handleParsedPayload({jsonrpc:'2.0',id:1,method})).result.tools
    .map(tool => tool.name).sort();
  for (const method of ['tools/list','server/discover']) {
    persistStartupConfig(managedConfig,{workspaceRoots:[work]});
    assert.deepEqual(await query(method),[]);
    persistStartupConfig(managedConfig,{fullAccess:false,workspaceRoots:[work]});
    assert.deepEqual(await query(method),['read_file','write_file']);
  }
});

test('scoped HTTP advertises only workspace files plus legacy echo and never grants desktop access', async t => {
  const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ac-scoped-http-')));
  const root = fs.mkdtempSync(path.join(dataDir,'work-'));
  const bridge = createStreamableHttpBridge({dataDir, port:0, profileDir:dataDir,
    fullAccess:false, workspaceRoots:[root], computerUseEnabled:true});
  t.after(async () => { await bridge.stop(); fs.rmSync(dataDir,{recursive:true,force:true}); });
  const {port, localControlToken} = await bridge.start();
  const url = 'http://127.0.0.1:' + port;
  const headers = {'X-Bridge-Local-Token':localControlToken};
  const rpc = async (method, params) => (await (await fetch(url+'/mcp', {method:'POST',
    headers:{Authorization:'Bearer '+bridge.oauth.getStaticBearerToken(),'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})).json()).result;
  const status = await (await fetch(url+'/api/status',{headers})).json();
  assert.equal(status.clientReadCheckSupported,false);
  assert.equal(status.layers.L5_tools.activeToolCount,2);
  assert.equal(status.capabilities.activeTools,2);
  assert.equal(status.capabilities.computerUse,false);
  assert.equal(status.capabilities.sshJumpHost,false);
  assert.equal(status.capabilities.shellAndFiles,false);
  assert.doesNotMatch(status.dotPrompt,/powershell|26 tools/i);
  for (const method of ['tools/list','server/discover']) {
    const {tools} = await rpc(method,{});
    assert.deepEqual(tools.map(x=>x.name).sort(),['echo','read_file','write_file']);
  }
  const denied = await rpc('tools/call',{name:'windows_status',arguments:{}});
  assert.equal(denied.isError,true);
  assert.equal((await rpc('tools/call',{name:'echo',arguments:{message:'ok'}})).isError,false);
  const scope = await fetch(url+'/api/scope',{method:'POST',headers,body:JSON.stringify({computerUseEnabled:true})});
  assert.equal(scope.status,409);
  assert.deepEqual(fs.readdirSync(root),[]);
});

test('read-only scope enforces the same discovery and calls over HTTP and managed stdio', async t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ac-read-only-')));
  const dataDir = fs.mkdtempSync(path.join(dir,'control-'));
  const root = fs.mkdtempSync(path.join(dir,'work-'));
  const managedConfig = path.join(dataDir,'bridge-config.json');
  const scope = {fullAccess:false, workspaceRoots:[root], workspaceReadOnly:true};
  persistStartupConfig(managedConfig,scope);
  const file = path.join(root,'example.txt');
  fs.writeFileSync(file, 'test content');
  const runtime = createWindowsFullMcpRuntime({managedConfig,env:{},homedir:dir,
    policyFilePath:path.join(dataDir,'bridge-policy.json')});
  const bridge = createStreamableHttpBridge({dataDir,port:0,profileDir:dataDir,...scope});
  t.after(async () => { await bridge.stop(); fs.rmSync(dir,{recursive:true,force:true}); });
  const {port,localControlToken} = await bridge.start();
  const url = 'http://127.0.0.1:' + port;
  const status = async () => (await fetch(url+'/api/status',{headers:{'X-Bridge-Local-Token':localControlToken}})).json();
  const http = async msg => (await fetch(url+'/mcp',{method:'POST',body:JSON.stringify(msg),
    headers:{Authorization:'Bearer '+bridge.oauth.getStaticBearerToken(),'Content-Type':'application/json'}})).json();
  const stdio = msg => runtime.handleParsedPayload(msg);
  const msg = (method,params={}) => ({jsonrpc:'2.0',id:1,method,params});
  const call = (name,target) => msg('tools/call',{name,arguments:{path:target,content:'must not write'}});
  const current = await status();
  assert.deepEqual(current.workspaceAccess,{version:1,mode:'read-only',rootCount:1,
    canRead:true,canCreate:false,canOverwrite:false});
  assert.equal(current.capabilities.activeTools,1);
  assert.equal(current.security.workspaceReadOnly,true);
  for (const rpc of [http,stdio]) {
    for (const method of ['server/discover','tools/list']) {
      const {tools} = (await rpc(msg(method))).result;
      assert.deepEqual(tools.map(x=>x.name).sort(), rpc === http ? ['echo','read_file'] : ['read_file']);
    }
    assert.match((await rpc(call('read_file',file))).result.content[0].text,/test content/);
    for (const [name,target] of [['write_file',file],['write_file',path.join(root,'new.txt')],
      ['read_file',managedConfig],['windows_status',file]]) {
      assert.equal((await rpc(call(name,target))).result.isError,true);
    }
    assert.equal(fs.readFileSync(file,'utf8'),'test content');
    assert.deepEqual(fs.readdirSync(root),['example.txt']);
  }
  for (const invalid of [{fullAccess:true},{workspaceReadOnly:'false'},{workspaceRoots:[root,root]},
    {workspaceRoots:[dir]}, {workspaceRoots:[fs.mkdtempSync(path.join(dataDir,'internal-'))]}]) {
    persistStartupConfig(managedConfig,{...scope,...invalid});
    assert.deepEqual((await stdio(msg('tools/list'))).result.tools,[]);
    assert.equal((await stdio(call('read_file',file))).result.isError,true);
  }
  persistStartupConfig(managedConfig,scope);
  bridge.security.setPaused(true);
  assert.equal((await status()).workspaceAccess.canRead,false);
  for (const rpc of [http,stdio]) {
    assert.equal((await rpc(call('read_file',file))).result.isError,true);
  }
});

test('operator controls the one local check; a pause discards it', async t => {
  const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ac-local-op-')));
  const root = fs.mkdtempSync(path.join(dataDir,'work-'));
  const bridge = createStreamableHttpBridge({dataDir, port:0, profileDir:dataDir,
    fullAccess:false, workspaceRoots:[root], getClientReadContext:()=>({root,binding:'local-test'})});
  t.after(async () => { await bridge.stop(); fs.rmSync(dataDir,{recursive:true,force:true}); });
  const {port, localControlToken} = await bridge.start();
  const url = 'http://127.0.0.1:' + port;
  const send = (body, headers={'X-Bridge-Local-Token':localControlToken}, api='/api/client-read') =>
    fetch(url + api,{method:'POST',headers,body:JSON.stringify(body)});
  const start = {action:'start',surface:'chatgpt'};
  assert.equal((await send(start,{})).status,403);
  assert.equal((await send(start,{'X-Bridge-Local-Token':localControlToken,Origin:'https://example.invalid'})).status,403);
  assert.equal((await send({...start,root:dataDir})).status,400);
  assert.deepEqual(fs.readdirSync(root),[]);
  const run = await (await send(start)).json();
  assert.equal(run.ok,true);
  assert.equal(path.dirname(path.dirname(run.file)),root);
  const peek = await (await send({action:'current'})).json();
  assert.deepEqual(peek,run);
  assert.equal((await send({action:'cancel'})).status,400);
  assert.equal((await (await send({action:'cancel',id:'stale'})).json()).code,'no-active-check');
  assert.equal((await send({},undefined,'/api/self-test')).status,409);
  assert.equal(fs.existsSync(run.file),true);
  assert.equal((await send({},undefined,'/api/pause')).status,200);
  assert.deepEqual(fs.readdirSync(root),[]);
  assert.equal((await (await send({action:'finish',id:run.id,answer:'ignored'})).json()).code,'no-active-check');
  assert.equal((await (await send(start)).json()).code,'bridge-paused');
});

test('read preflight on a live loopback Bridge is advisory and never creates or resumes work', async t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ac-live-preflight-')));
  const dataDir = fs.mkdtempSync(path.join(dir,'control-'));
  const workspace = fs.mkdtempSync(path.join(dir,'test-'));
  const changed = fs.mkdtempSync(path.join(dir,'other-'));
  const settings = {fullAccess:false, workspaceRoots:[workspace], workspaceReadOnly:true};
  const config = path.join(dataDir,'bridge-config.json');
  persistStartupConfig(config,settings);
  const releaseId = '5.11.1-0123456789ab';
  fs.writeFileSync(path.join(dataDir,'current-release.json'),JSON.stringify({schemaVersion:1,releaseId,
    relativeRoot:'releases/'+releaseId,version:'5.11.1',manifestSha256:'0'.repeat(64)}));
  fs.writeFileSync(path.join(dataDir,'test.yaml'),JSON.stringify({config_version:1,
    control_plane:{tunnel_id:'test-tunnel',api_key:'env:LOCAL_TEST_ONLY'}}));
  let hold = null, managedChecks = 0, comparisons = 0, agreement = null;
  const bridge = createStreamableHttpBridge({...settings, dataDir, port:0, profileDir:dataDir, openaiProfile:'test',
    tunnelMode:'openai',version:'5.11.1',releaseId,
    getTunnelHealth:()=>({profile:'test',ready:true,healthy:true,reachable:true,checkedAt:Date.now()}),
    getStartupRegistrationVerified:()=>false,
    getClientReadPreflight:status=>clientReadPreflightCode(status,dataDir,hold),
    getClientReadContext:status=>clientReadContext(status,dataDir,hold,()=>{managedChecks++;return true;},
      alias=>{ assert.equal(alias,'test'); comparisons++; return agreement; })});
  t.after(async () => { await bridge.stop(); fs.rmSync(dir,{recursive:true,force:true}); });
  const {port,localControlToken} = await bridge.start();
  const url = 'http://127.0.0.1:' + port;
  const headers = {'X-Bridge-Local-Token':localControlToken};
  const get = async () => (await fetch(url+'/api/status',{headers})).json();
  const post = async body => (await fetch(url+'/api/client-read',{headers,method:'POST',body:JSON.stringify(body)})).json();
  const view = await (await fetch(url+'/ui')).text();
  const {runInNewContext} = await import('node:vm');
  const block = runInNewContext(view.slice(view.indexOf('function readBlocker('),
    view.indexOf('function renderClientRead('))+'readBlocker');
  const ready = await get();
  assert.equal(ready.clientReadPreflight.code,'verify-client-read');
  assert.equal(ready.startupRegistrationVerified,false);
  assert.equal(block(ready),'');
  for (const change of [{oneClickConflict:true},{oneClick:{tunnelId:'other'}},
      {officialProfile:{...ready.officialProfile,alias:'other'}},
      {tunnelHealth:{...ready.tunnelHealth,profileHold:'profile_changed'}}]) {
    assert.equal(block({...ready,...change}),'review-profile');
  }
  assert.equal(block({...ready,clientReadPreflight:undefined}),'review-upgrade');
  assert.equal(block({...ready,clientReadPreflight:{...ready.clientReadPreflight,observedAt:Date.now()-36000}}),'refresh-observation');
  assert.equal(clientReadNextStep(ready,null,'request-required',releaseId).code,'review-workspace');
  assert.equal(clientReadNextStep(ready,null,'matched',releaseId).code,'verify-client-read');
  assert.equal(managedChecks,0);
  assert.deepEqual(fs.readdirSync(workspace),[]);
  const request = {action:'start',surface:'chatgpt'};
  persistStartupConfig(config,{...settings,workspaceRoots:[changed]});
  assert.equal((await post(request)).code,'review-workspace');
  assert.equal(block(await get()),'review-workspace');
  hold = 'profile_changed';
  assert.equal(block(await get()),'review-profile');
  assert.equal((await post(request)).code,'review-profile');
  assert.equal(managedChecks,0);
  for (const root of [workspace,changed]) assert.deepEqual(fs.readdirSync(root),[]);
  hold = null;
  persistStartupConfig(config,settings);
  assert.equal(comparisons,0);
  const matching = {recordsAgree:true, matchesRuntime:true, matchesRegistry:true};
  const drift = {enabled:true, matchesFile:false, matchesRuntime:false};
  for (const conflict of [{...matching, startup:drift}, {...matching, recordsAgree:false, matchesRuntime:false}]) {
    agreement = conflict;
    assert.deepEqual(await post(request), {ok:false, code:'review-profile'});
    assert.deepEqual(fs.readdirSync(workspace),[]);
  }
  for (const action of ['current','finish']) {
    agreement = {...matching, startup:{...drift, enabled:false}};
    const probe = await post(request);
    assert.equal(probe.ok,true);
    agreement = {...matching, startup:drift};
    const result = await post(action === 'current' ? {action} : {action,id:probe.id,answer:'ignored'});
    assert.equal(result.code,'context-changed');
    assert.equal(result.cleaned,true);
    assert.deepEqual(fs.readdirSync(workspace),[]);
  }
  agreement = null;
  const active = await post(request);
  assert.equal(active.ok,true);
  assert.ok(managedChecks>0);
  const before = managedChecks;
  const previousComparisons = comparisons;
  assert.equal(block(await get()),'');
  assert.equal(managedChecks,before);
  assert.equal(comparisons,previousComparisons);
  assert.equal(fs.existsSync(active.file),true);
  assert.equal((await post({action:'cancel',id:active.id})).cleaned,true);
  assert.deepEqual(fs.readdirSync(workspace),[]);
  bridge.security.setPaused(true);
  assert.equal(block(await get()),'bridge-paused');
  assert.equal((await post(request)).code,'bridge-paused');
  assert.equal(comparisons,previousComparisons);
});

test('a single matching workspace and current managed release are required for a client read', t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ac-context-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root = fs.mkdtempSync(path.join(dir,'work-'));
  const scope = {fullAccess:false,workspaceRoots:[root]};
  const cfg = path.join(dir,'bridge-config.json');
  const releaseId = '5.11.1-0123456789ab';
  const status = {tunnelMode:'openai', runningReleaseId:releaseId,security:{...scope,paused:false},
    officialProfile:{valid:true,alias:'test',tunnelId:'fixture'},
    tunnelHealth:{profile:'test',checkedAt:Date.now(),ready:true,healthy:true,reachable:true}};
  const check = (changes={})=>clientReadContext({...status,...changes},dir,null,()=>true,()=>null);
  const preflight = {v:1,observedAt:Date.now(),code:'verify-client-read'};
  const current = {...status, clientReadCheckSupported:true, clientReadPreflight:preflight};
  assert.equal(clientReadNextStep(status,null,'matched',releaseId).code,'review-upgrade');
  assert.equal(clientReadNextStep({...current,clientReadPreflight:undefined},null,'matched',releaseId).code,'review-upgrade');
  for (const [p,code] of [
    [{v:2},'not-ready'], [{code:'__proto__'},'not-ready'], [{code:'review-workspace'},'review-workspace'],
    [{observedAt:Date.now()-36000},'refresh-observation'], [{observedAt:Date.now()+60000},'refresh-observation'],
    [{code:'bridge-paused'},'bridge-paused']
  ]) {
    assert.equal(clientReadNextStep({...current,clientReadPreflight:{...preflight,...p}},null,'matched',releaseId).code,code);
  }
  assert.equal(clientReadNextStep(current,'profile_changed','matched',null).code,'review-profile');
  assert.equal(clientReadNextStep(current,null,'matched','5.11.1-ffffffffffff').code,'review-upgrade');
  assert.equal(clientReadNextStep(current,null,'mismatch',releaseId).code,'review-workspace');
  assert.equal(clientReadNextStep(current,null,'matched',releaseId).code,'verify-client-read');
  for (const change of [{oneClickConflict:true},{oneClick:{tunnelId:'other'}},
      {officialProfile:{...status.officialProfile,alias:'other'}}]) {
    assert.equal(clientReadNextStep({...current,...change},null,'matched',releaseId).code,'review-profile');
    assert.equal(check(change).code,'review-profile');
  }
  assert.equal(check().code,'review-workspace');
  persistStartupConfig(cfg, {workspaceRoots:[root]});
  assert.equal(check().code,'review-workspace');
  persistStartupConfig(cfg, scope);
  assert.equal(check().code,'review-upgrade');
  fs.writeFileSync(path.join(dir,'current-release.json'), JSON.stringify({schemaVersion:1,releaseId,
    relativeRoot:'releases/'+releaseId, version:'5.11.1', manifestSha256:'0'.repeat(64)}));
  assert.equal(check().root,root);
  const otherBuild = {runningReleaseId:'5.11.1-ffffffffffff'};
  const compare = (diff,code) => {
    assert.equal(clientReadPreflightCode({...status,...diff},dir,null),code);
    assert.equal(check(diff).code ?? 'verify-client-read',code);
  };
  compare({},'verify-client-read');
  compare(otherBuild,'review-upgrade');
  assert.equal(clientReadContext(status,dir,null,()=>{
    persistStartupConfig(cfg, {...scope,workspaceRoots:[dir]});
    return true;
  },()=>null).code,'review-workspace');
  compare(otherBuild,'review-workspace');
  persistStartupConfig(cfg, scope);
  assert.equal(clientReadContext(status,dir,null,()=>{
    persistStartupConfig(cfg, scope);
    return true;
  },()=>null).code,'context-changed');
  persistStartupConfig(path.join(dir,'bridge-policy.json'),{paused:true});
  compare(otherBuild,'bridge-paused');
  persistStartupConfig(path.join(dir,'bridge-policy.json'),{paused:false});
  compare({},'verify-client-read');
  persistStartupConfig(cfg, {...scope,workspaceReadOnly:true});
  assert.equal(check().code,'review-workspace');
  persistStartupConfig(cfg, scope);
  assert.equal(check({security:{...scope,paused:false,workspaceReadOnly:true}}).code,'review-workspace');
  assert.equal(check({security:{...scope,paused:false,fullAccess:true}}).code,'review-workspace');
  assert.equal(check({security:{...scope,paused:true}}).code,'bridge-paused');
  assert.equal(check({runningReleaseId:'old'}).code,'review-upgrade');
  assert.equal(check({oneClickConflict:true}).code,'review-profile');
  assert.equal(clientReadContext(status,dir,'profile_changed',assert.fail).code,'review-profile');
  assert.equal(clientReadContext(status,dir,null,()=>false).code,'review-profile');
  const agreement = {recordsAgree:true,matchesRegistry:true,matchesRuntime:true};
  const withProfile = profile => clientReadContext(status,dir,null,()=>true,()=>profile);
  assert.equal(withProfile({...agreement,startup:null}).code,'review-profile');
  assert.ok(withProfile(agreement).binding);
  // Replacing one file, even with the same final contents, invalidates the previous run.
  const run = createClientReadCheck({dataDir:dir,context:check});
  t.after(() => run.cancel());
  for (const input of [cfg,path.join(dir,'current-release.json'),path.join(dir,'bridge-policy.json')]) {
    if (!fs.existsSync(input)) persistStartupConfig(input,{paused:false});
    const original = JSON.parse(fs.readFileSync(input,'utf8'));
    const active = run.start('chatgpt');
    assert.equal(active.ok,true);
    persistStartupConfig(input,original);
    assert.deepEqual(run.current(),{ok:false,code:'context-changed',cleaned:true});
    const replacement = run.start('dot');
    assert.equal(replacement.ok,true);
    assert.equal(run.finish(active.id,'old').code,'no-active-check');
    assert.deepEqual(run.current(),replacement);
    assert.equal(run.cancelById(replacement.id).cleaned,true);
  }
  persistStartupConfig(cfg, {...scope,workspaceRoots:[dir]});
  assert.equal(check().code,'review-workspace');
});

test('a saved read-only directory cannot silently become writable on restart', t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ac-scope-mode-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const dataDir = fs.mkdtempSync(path.join(dir,'control-'));
  const root = fs.mkdtempSync(path.join(dir,'work-'));
  const scope = {fullAccess:false,workspaceRoots:[root],workspaceReadOnly:true};
  const resolve = (saved,...args) => resolveStartupScope(parseBridgeCliArgs(['start','--data-dir',dataDir,...args]),saved);
  assert.deepEqual(resolve({},'--workspace',root,'--workspace-read-only'),scope);
  assert.deepEqual(resolve(scope),scope);
  assert.deepEqual(resolve(scope,'--workspace-only'),scope);
  for (const args of [['--full-access'], ['--disable-sensitive-guard'],['--workspace',dir]]) {
    assert.throws(() => resolve(scope,...args),/workspace/);
  }
  for (const diff of [{workspaceReadOnly:'true'},{workspaceRoots:[]},{workspaceRoots:[root,root]},
    {fullAccess:true},{workspaceRoots:[dataDir]},{workspaceRoots:[dir]},
    {protectSensitivePaths:null},{protectSensitivePaths:'false'}]) {
    assert.throws(() => resolve({...scope,...diff}),/workspace/);
  }
  const file = path.join(dataDir,'bridge-config.json');
  persistStartupConfig(file,scope);
  assert.equal(defaultStartupWorkspace(file,[root]).matchesRequested,true);
  persistStartupConfig(file,{...scope,workspaceRoots:[dataDir]});
  assert.equal(defaultStartupWorkspace(file,[dataDir]).mode,'unconfirmed');
  assert.throws(()=>resolve({},'--workspace-read-only'),/workspace/);
  assert.throws(()=>resolve({},'--full-access','--workspace',root,'--workspace-read-only'),/workspace/);
  assert.equal(workspaceCheck(workspaceSnapshot(scope,[root]),
    workspaceSnapshot({...scope,workspaceReadOnly:false},[root])),'mismatch');
});

// Staged writes need an independent opt-in and always use a disposable workspace.
// A local manifest alone is not proof that the candidate came from this checkout.
function stagedEntry(kind, id = process.env.AC_TEST_STAGED_READ_RELEASE) {
  if (!id) return null;
  assert.match(id,/^\d+\.\d+\.\d+-[a-f0-9]{12}$/);
  assert.equal(process.platform,'win32');
  const dir = path.join(process.env.LOCALAPPDATA,'AgentContinueBridge');
  const release = verifyImmutableReleaseDir(dir,id);
  assert.equal(release.ok,true);
  assert.equal(release.manifest.workspacePolicyVersion,1);
  for (const file of REQUIRED_RELEASE_FILES) {
    const bytes = execFileSync('git',['cat-file','blob','HEAD:'+file],{
      cwd:fileURLToPath(new URL('../',import.meta.url)),windowsHide:true,timeout:10000
    });
    assert.equal(release.manifest.files[file],createHash('sha256').update(bytes).digest('hex'),file);
  }
  assert.ok(release[kind], 'Missing staged entry: '+kind);
  return release[kind];
}

test('operator API correlates a separate stdio process without counting it as HTTP or asserting hosted identity', async t => {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-receipt-')));
  const dir = fs.mkdtempSync(path.join(temp,'control-'));
  const root = fs.mkdtempSync(path.join(temp, 'work-' + 'x'.repeat(64)));
  const audit = path.join(dir, 'audit.jsonl');
  const context = {root, binding:'first'};
  const scope = {fullAccess:false,workspaceRoots:[root],workspaceReadOnly:true};
  persistStartupConfig(path.join(dir, 'bridge-config.json'), scope);
  const bridge = createStreamableHttpBridge({dataDir:dir, port:0, profileDir:dir,
    ...scope, getClientReadContext:()=>context});
  t.after(async () => { await bridge.stop(); fs.rmSync(temp,{recursive:true,force:true}); });
  const {port, localControlToken} = await bridge.start();
  const url = 'http://127.0.0.1:' + port;
  const headers = {'X-Bridge-Local-Token':localControlToken};
  const check = async body => (await fetch(url+'/api/client-read',{method:'POST',headers,body:JSON.stringify(body)})).json();
  const status = async () => (await fetch(url+'/api/status',{headers})).json();
  fs.writeFileSync(audit, 'ignore prior invalid history'.repeat(3000)+'\n');
  const entry = stagedEntry('mcpEntry') ?? fileURLToPath(new URL('../native/desktop-commander/windows-full-mcp.mjs', import.meta.url));
  for (const surface of ['chatgpt','dot']) {
    const probe = await check({action:'start',surface});
    assert.equal(probe.ok,true);
    assert.equal((await check({action:'start',surface})).code,'check-in-progress');
    assert.equal((await check({action:'finish',id:'wrong',answer:''})).code,'no-active-check');
    assert.ok((await status()).upgradeBlockers.includes('client-read'));
    const command = {jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'read_file',arguments:{path:probe.file}}};
    const res = spawnSync(process.execPath,[entry],{windowsHide:true, encoding:'utf8',timeout:10000,
      cwd:dir, input:JSON.stringify(command)+'\n',
      env:{SystemRoot:process.env.SystemRoot, HOME:dir, USERPROFILE:dir, LOCALAPPDATA:dir,
        AC_BRIDGE_POLICY_FILE:path.join(dir,'bridge-policy.json'), AC_BRIDGE_AUDIT_LOG:audit}});
    assert.equal(res.status,0);
    const answer = JSON.parse(res.stdout).result.content[0].text.match(/AC_HOSTED_READ_\w+/)?.[0];
    assert.ok(answer && !JSON.stringify(probe).includes(answer));
    const observed = await status();
    assert.equal(observed.security.totalCalls,0);
    assert.equal(JSON.stringify(observed).includes(answer),false);
    assert.equal(fs.readFileSync(audit,'utf8').includes(answer),false);
    assert.deepEqual(await check({action:'current'}),probe);
    const finish = {action:'finish',id:probe.id,answer};
    assert.deepEqual(await check(finish),{ok:true,code:'read-correlated',cleaned:true,clientIdentityVerified:false});
    assert.deepEqual(fs.readdirSync(root),[]);
    assert.equal((await check(finish)).ok,false);
    const query = {action:'result',id:probe.id};
    const lookup = extra => fetch(url+'/api/client-read',{method:'POST',headers,body:JSON.stringify(query),...extra});
    assert.equal((await lookup({headers:{}})).status,403);
    assert.equal((await lookup({body:JSON.stringify({...query,answer})})).status,400);
    const auditSize = fs.statSync(audit).size;
    const response = await lookup();
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'no-store');
    const recovered = await response.json();
    assert.equal(recovered.code,'read-correlated');
    assert.equal(recovered.surface,surface);
    assert.equal(recovered.clientIdentityVerified,false);
    assert.equal(recovered.expiresAt,probe.expiresAt);
    assert.ok(recovered.checkedAt >= probe.expiresAt-300000 && recovered.checkedAt < probe.expiresAt);
    assert.ok(!JSON.stringify(recovered).includes(answer) && !JSON.stringify(recovered).includes(root));
    assert.deepEqual(await check(query),recovered);
    assert.equal((await check({action:'current'})).code,'no-active-check');
    assert.equal((await check({...query,id:randomUUID()})).code,'result-unavailable');
    assert.equal(fs.statSync(audit).size,auditSize);
    assert.equal((await status()).upgradeBlockers.includes('client-read'),false);
    assert.equal(JSON.stringify(await status()).includes(probe.id),false);
    assert.equal((await fetch(url+'/api/pause',{method:'POST',headers,body:'{}'})).status,200);
    assert.equal((await check(query)).code,'result-unavailable');
    assert.equal((await fetch(url+'/api/resume',{method:'POST',headers,body:'{}'})).status,200);
    assert.equal((await check(query)).code,'result-unavailable');
  }
});

test('operator panel recovers only the interrupted finish id and never resubmits a marker', async t => {
  const {runInNewContext} = await import('node:vm');
  const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ac-panel-reply-')));
  const bridge = createStreamableHttpBridge({dataDir, port:0, fullAccess:false, profileDir:dataDir});
  t.after(async () => { await bridge.stop(); fs.rmSync(dataDir,{recursive:true,force:true}); });
  const {port} = await bridge.start();
  const view = await (await fetch('http://127.0.0.1:'+port+'/ui')).text();
  const source = view.slice(view.indexOf('const readEl ='),view.indexOf('const readHash ='));
  const now = Date.now(), id = randomUUID();
  const run = {ok:true,id,file:'private/file',surface:'dot',expiresAt:now+50000};
  const outcome = {ok:true,code:'read-correlated',cleaned:true,clientIdentityVerified:false};
  const receipt = {...outcome,id,surface:'dot',checkedAt:now,expiresAt:run.expiresAt};
  const status = {ok:true,clientReadCheckSupported:true,tunnelHealth:{checkedAt:now},
    clientReadPreflight:{v:1,observedAt:now,code:'verify-client-read'},
    security:{paused:false,workspaceRoots:['private'],fullAccess:false,workspaceReadOnly:true},
    workspaceAccess:{canRead:true},capabilities:{workspaceTools:['read_file']}};
  const memo = new Map();
  const storage = {getItem:k=>memo.get(k), setItem:(k,v)=>memo.set(k,v), removeItem:k=>memo.delete(k)};
  const calls = [];
  const lost = ()=>{throw Error('response lost');};
  function panel(finish,result,sessionStorage=storage) {
    const elements = new Map();
    function getElementById(key) {
      if (!elements.has(key)) elements.set(key,{value:'',setAttribute(){},get selectedOptions(){return [{textContent:this.value}];}});
      return elements.get(key);
    }
    const ui = runInNewContext(source+'({submitRead,renderClientRead})',{
      document:{getElementById},lang:'en',currentStatus:status,sessionStorage,
      api:async (method,route,body)=>{
        calls.push(JSON.parse(JSON.stringify(body)));
        if (body.action==='result') return result();
        if (body.action==='finish') return finish();
        return {...run};
      },
    });
    return {...ui,el:name=>getElementById('read'+name)};
  }
  async function submit(ui) {
    await ui.submitRead('current');
    ui.el('Answer').value='private-answer';
    await ui.submitRead('finish');
    assert.equal(ui.el('Answer').value,'');
  }
  const first=panel(lost,lost);
  await submit(first);
  assert.match(first.el('Outcome').textContent,/unavailable/);
  assert.deepEqual([...memo.values()],[id]);
  const reload=panel(lost,()=>receipt);
  await reload.submitRead('current');
  assert.match(reload.el('Outcome').textContent,/Target dot .*Read matched.*not verified/);
  assert.equal(memo.size,0);
  assert.deepEqual(calls.map(c=>c.action),['current','finish','result','result']);
  for (const c of calls.slice(-2)) assert.deepEqual(c,{action:'result',id});
  reload.renderClientRead({...status,security:{paused:true}});
  reload.renderClientRead(status);
  assert.doesNotMatch(reload.el('Outcome').textContent,/Read matched/);
  for (const diff of [{id:randomUUID()},{surface:'chatgpt'},{expiresAt:run.expiresAt-1},
      {clientIdentityVerified:true},{checkedAt:now+5000},{cleaned:undefined}]) {
    const ui=panel(()=>({}),()=>({...receipt,...diff}));
    await submit(ui);
    assert.doesNotMatch(ui.el('Outcome').textContent,/Read matched/);
    assert.equal(memo.size,0);
  }
  const noStorage=panel(lost,()=>receipt,{getItem:lost,setItem:lost,removeItem:lost});
  await submit(noStorage);
  assert.match(noStorage.el('Outcome').textContent,/Read matched/);
  const ordinary=panel(()=>outcome,lost);
  await submit(ordinary);
  assert.match(ordinary.el('Outcome').textContent,/Read matched/);
  assert.equal(calls.at(-1).action,'finish');
  assert.equal(memo.size,0);
  let reply;
  const delayed = panel(()=>new Promise(resolve=>{reply=resolve;}),lost);
  await delayed.submitRead('current');
  delayed.el('Answer').value='private-answer';
  const inflight = delayed.submitRead('finish');
  delayed.renderClientRead({...status,security:{paused:true}});
  delayed.renderClientRead(status);
  reply(outcome);
  await inflight;
  assert.doesNotMatch(delayed.el('Outcome').textContent,/Read matched/);
  assert.equal(memo.size,0);
  ordinary.renderClientRead({...status,clientReadPreflight:{...status.clientReadPreflight,code:'review-profile'}});
  ordinary.renderClientRead(status);
  assert.doesNotMatch(ordinary.el('Outcome').textContent,/Read matched/);
  const changed = panel(lost,lost);
  await changed.submitRead('current');
  changed.el('Answer').value='private-answer';
  const count = calls.length;
  changed.renderClientRead({...status,oneClickConflict:true});
  assert.equal(changed.el('Answer').value,'');
  assert.equal(changed.el('Prompt').textContent,'');
  assert.equal(calls.length,count);
});

test('only the last read outcome survives a dropped reply, without reviving the check or extending its deadline', t => {
  const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ac-result-')));
  const root = fs.mkdtempSync(path.join(dataDir,'work-'));
  let ts = Date.now(), binding = 'first';
  const opts = {dataDir,now:()=>ts,context:() => {
    if (!binding) throw Error('unavailable');
    return {root,binding};
  }};
  const run = createClientReadCheck(opts);
  const missing = {ok:false,code:'result-unavailable'};
  t.after(()=>{ run.cancel(); fs.rmSync(dataDir,{recursive:true,force:true}); });
  const first = run.start('dot');
  assert.deepEqual(run.result(first.id),missing);
  assert.equal(run.pending(),true);
  fs.writeFileSync(first.file,'user-edited');
  ts = first.expiresAt - 2;
  run.finish(first.id,'wrong');
  const expected = {id:first.id,ok:false,code:'unconfirmed',cleaned:false,clientIdentityVerified:false,
    checkedAt:ts,expiresAt:first.expiresAt,surface:'dot'};
  assert.deepEqual(run.result(first.id),expected);
  assert.equal(fs.readFileSync(first.file,'utf8'),'user-edited');
  assert.deepEqual(createClientReadCheck(opts).result(first.id),missing);
  assert.deepEqual(run.result('wrong'),missing);
  ts++;
  assert.deepEqual(run.result(first.id),expected);
  ts++;
  assert.deepEqual(run.result(first.id),missing);
  for (const cause of ['backwards','context','unavailable','new','cancel','replaced']) {
    const {id} = run.start('chatgpt');
    run.finish(id,'wrong');
    assert.equal(run.result(id).code,'unconfirmed',cause);
    if (cause === 'backwards') ts--;
    if (cause === 'context') binding='different';
    if (cause === 'unavailable') binding=null;
    if (cause === 'new') run.start('dot');
    if (cause === 'cancel') run.cancel();
    if (cause === 'replaced') {
      fs.renameSync(root,root+'-old');
      fs.mkdirSync(root);
    }
    assert.deepEqual(run.result(id),missing,cause);
    binding='first';
    ts++;
    assert.deepEqual(run.result(id),missing,cause);
    run.cancel();
  }
});

test('read check rejects replay, bad audits, changed scope and edited files', t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-correlation-')));
  const root = fs.mkdtempSync(path.join(dir, 'work-'));
  let now = Date.now();
  let state = {root,binding:'first'};
  const check = createClientReadCheck({dataDir:dir,context:()=>{
    if (!state) throw Error('unavailable');
    return state;
  },now:()=>now});
  t.after(() => { check.cancel(); fs.rmSync(dir,{recursive:true,force:true}); });
  state = {root:dir,binding:'first'};
  assert.equal(check.start('dot').code,'review-workspace');
  state = {root,binding:'first'};
  assert.equal(check.start('dot').ok,true);
  state = null;
  assert.deepEqual(check.current(),{ok:false,code:'context-changed',cleaned:true});
  assert.equal(check.pending(),false);
  state = {root,binding:'first'};
  for (const kind of ['wrong-answer','absent','duplicate','truncated','foreign','blocked','stale','changed','expired','edited','rotated','overflow','clock-back','binding']) {
    const {id,file} = check.start('dot');
    const answer = fs.readFileSync(file,'utf8');
    const row = JSON.stringify({at:new Date(now - (kind === 'stale' ? 1 : 0)).toISOString(),tool:'read_file',
      outcome:kind === 'blocked'?'blocked':'ok',summary:file,durationMs:1,
      principal:kind === 'foreign'?'self-test':'openai-tunnel-stdio:openai-official-tunnel'});
    if (kind !== 'absent') fs.appendFileSync(path.join(dir,'audit.jsonl'),
      kind === 'truncated' ? row : (row+'\n').repeat(kind === 'duplicate'?2:1));
    if (kind === 'expired') now += 300000;
    if (kind === 'clock-back') now -= 1;
    if (kind === 'rotated') {
      fs.renameSync(path.join(dir,'audit.jsonl'),path.join(dir,'old-audit.jsonl'));
      fs.writeFileSync(path.join(dir,'audit.jsonl'),row+'\n');
    }
    if (kind === 'overflow') fs.appendFileSync(path.join(dir,'audit.jsonl'),' '.repeat(65536)+'\n');
    if (kind === 'binding') state = {root,binding:'second'};
    if (kind === 'changed') state = {code:'bridge-paused'};
    if (kind === 'edited') fs.writeFileSync(file,'user-owned');
    const result = check.finish(id,kind === 'wrong-answer' ? 'wrong' : answer);
    assert.equal(result.ok,false,kind);
    if (kind === 'edited') {
      assert.equal(result.cleaned,false);
      assert.equal(fs.readFileSync(file,'utf8'),'user-owned');
    } else assert.equal(fs.existsSync(path.dirname(file)),false,kind);
    if (kind === 'changed') assert.equal(check.start('dot').code,'bridge-paused');
    state = {root,binding:'first'};
  }
  assert.equal(fs.readdirSync(root).length,1);
});

test('managed stdio reads saved scope and delivers a reversible local file', async t => {
  const candidate = stagedEntry('mcpEntry', process.env.AC_TEST_STAGED_DELIVERY_RELEASE ?? '');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-stdio-'));
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(dir, 'work-')));
  const cfg = path.join(dir, 'bridge-config.json');
  const task = randomUUID();
  const file = path.join(root, task + '.txt');
  const audit = path.join(dir, 'audit.jsonl');
  persistStartupConfig(cfg, {fullAccess:false, workspaceRoots:[root]});
  const entry = candidate ?? fileURLToPath(new URL('../native/desktop-commander/windows-full-mcp.mjs', import.meta.url));
  const options = {windowsHide:true, cwd:dir, timeout:10000,
    env:{SystemRoot:process.env.SystemRoot, HOME:dir, USERPROFILE:dir, LOCALAPPDATA:dir,
      AC_BRIDGE_POLICY_FILE:path.join(dir,'bridge-policy.json'), AC_BRIDGE_AUDIT_LOG:audit}};
  const proc = spawn(process.execPath, [entry], options);
  const done = once(proc,'exit');
  t.after(async () => {
    proc.kill('SIGKILL');
    await done;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const lines = createInterface({input:proc.stdout})[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params = {}) {
    proc.stdin.write(JSON.stringify({jsonrpc:'2.0', id:++id, method, params})+'\n');
    const reply = JSON.parse((await lines.next()).value);
    assert.equal(reply.id,id);
    return reply.result;
  }
  const call = (name, target) => rpc('tools/call',{name,arguments:name === 'read_file'
    ? {path:target} : {path:target,content:'local delivery ' + task}});
  assert.deepEqual((await rpc('tools/list')).tools.map(x=>x.name).sort(), ['read_file','write_file']);
  assert.deepEqual((await rpc('server/discover')).tools.map(x=>x.name).sort(), ['read_file','write_file']);
  assert.equal((await call('write_file',file)).isError,false);
  assert.equal(fs.readFileSync(file,'utf8'),'local delivery ' + task);
  assert.equal((await call('write_file',path.join(dir,'outside.txt'))).isError,true);
  assert.equal(fs.existsSync(path.join(dir,'outside.txt')),false);
  fs.writeFileSync(cfg,'{');
  assert.equal((await call('read_file',file)).isError,true);
  persistStartupConfig(cfg, {fullAccess:false, workspaceRoots:[dir]});
  assert.deepEqual((await rpc('tools/list')).tools, []);
  assert.deepEqual((await rpc('server/discover')).tools, []);
  persistStartupConfig(cfg, {fullAccess:false, workspaceRoots:[root]});
  const read = await call('read_file',file);
  assert.equal(read.isError,false);
  assert.match(read.content[0].text,/local delivery/);
  proc.stdin.end();
  assert.equal((await done)[0], 0);
  const request = {jsonrpc:'2.0',id:task,method:'tools/call',params:{name:'read_file',arguments:{path:file}}};
  const restarted = spawnSync(process.execPath, [entry], {
    ...options, encoding:'utf8', input:JSON.stringify(request)+'\n',
  });
  assert.equal(restarted.status, 0);
  const reply = JSON.parse(restarted.stdout);
  assert.equal(reply.id, task);
  assert.equal(reply.result.isError, false);
  assert.ok(reply.result.content[0].text.includes(task));
  assert.equal(fs.readFileSync(file,'utf8'), 'local delivery ' + task);
  assert.deepEqual(fs.readdirSync(root), [task + '.txt']);
  const events = fs.readFileSync(audit,'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(e => e.outcome), ['ok','blocked','blocked','ok','ok']);
  assert.deepEqual(events.filter(e => e.outcome === 'ok').map(e => e.tool),
    ['write_file', 'read_file', 'read_file']);
  fs.unlinkSync(file);
  assert.equal(fs.existsSync(file),false);
});

test('review-install with no daemon or release does not create a configuration or infer a failure', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ac-unobserved-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const cli = fileURLToPath(new URL('../bridge/windows-bridge-cli.mjs',import.meta.url));
  const result = spawnSync(process.execPath,[cli,'review-install','--data-dir',dir],
    {windowsHide:true,timeout:8000,encoding:'utf8'});
  assert.equal(result.status,0);
  const review = JSON.parse(result.stdout);
  assert.equal(review.bridge,'unobserved');
  assert.equal(review.nextStep,'check-local-bridge');
  assert.equal(review.releases.running,'unobserved');
  assert.equal(review.releases.selected.state,'absent');
  assert.equal(result.stdout.includes('ac-unobserved-'),false);
  assert.deepEqual(fs.readdirSync(dir),[]);
});
function isolatedCliOptions(dir) {
  return { windowsHide:true, env: { HOME:dir, USERPROFILE:dir, LOCALAPPDATA:dir, APPDATA:dir,
    AC_DISABLE_BOOT_HEAL:'1', PATH:process.env.PATH,
    ...(process.platform === 'win32' ? {SystemRoot:process.env.SystemRoot} : {}) } };
}

test('one-click never runs offline after a live refusal or lost response', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ac-one-click-'));
  const cli = fileURLToPath(new URL('../bridge/windows-bridge-cli.mjs',import.meta.url));
  // A cold run would report bridge_paused on stdout. No setup is permitted here.
  persistStartupConfig(path.join(dir,'bridge-policy.json'),{paused:true});
  persistStartupConfig(path.join(dir,'bridge-config.json'),{mode:'local',openaiProfile:'cold-fixture'});
  fs.writeFileSync(path.join(dir,'local-control-token.txt'),'fixture-only');
  const calls = [];
  let response = 409;
  const server = createHttpServer(async (req,res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push([req.method,req.url,JSON.parse(body).profile]);
    if (response === 'lost') return res.destroy();
    if (response === 'invalid') return res.end('not-json');
    if (response === 'incomplete') return res.end('{}');
    res.writeHead(response,{'Content-Type':'application/json'});
    res.end(JSON.stringify(response === 200 ? {ok:true} : {ok:false,error:'fixture-private-error'}));
  }).listen(0,'127.0.0.1');
  t.after(() => { server.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  await once(server,'listening');
  const port = server.address().port;
  const args = [cli,'one-click','--data-dir',dir,'--port',String(port),
    '--no-download','--skip-persistence'];
  const run = (...extra) => new Promise(resolve => {
    execFile(process.execPath,[...args,...extra],{...isolatedCliOptions(dir),timeout:10000},
      (err,stdout,stderr) => resolve({exit:err?.code ?? 0,stdout,stderr}));
  });
  for (const [reply,code] of [[409,'one_click_already_running'],[423,'bridge_paused'],[403,'one_click_rejected'],
      [408,'one_click_result_unknown'],[500,'one_click_result_unknown'],['lost','one_click_result_unknown'],
      ['invalid','one_click_result_unknown'],['incomplete','one_click_result_unknown']]) {
    response = reply;
    const result = await run();
    assert.equal(result.exit,1);
    assert.equal(result.stdout,'');
    assert.deepEqual(JSON.parse(result.stderr),{ok:false,error:code});
    assert.deepEqual(calls.splice(0),[['POST','/api/one-click',undefined]]);
  }
  response = 200;
  assert.equal((await run('--profile','explicit-alias')).exit,0);
  assert.deepEqual(calls.splice(0),[['POST','/api/one-click','explicit-alias']]);
  await new Promise(resolve => server.close(resolve));
  const fence = await acquireSingleInstanceFence({dataDir:dir});
  assert.equal(fence.acquired,true);
  try {
    assert.equal(JSON.parse((await run()).stderr).error,'one_click_daemon_unavailable');
  } finally { await fence.release(); }
  const liveRecord = path.join(dir,'bridge-port.json');
  persistStartupConfig(liveRecord,{pid:process.pid,port});
  assert.equal(JSON.parse((await run()).stderr).error,'one_click_daemon_unavailable');
  fs.unlinkSync(liveRecord);
  const cold = JSON.parse((await run()).stdout);
  assert.equal(cold.error,'bridge_paused');
  assert.equal(cold.profile,'cold-fixture');
  fs.unlinkSync(path.join(dir,'local-control-token.txt'));
  assert.equal(JSON.parse((await run()).stdout).error,'bridge_paused');
});

test('manual pause and exact workspace survive a fresh local Bridge process without connection or scope flags', t => restartWithScope(t,false));
test('read-only and pause survive a new Bridge process without connection or scope flags', t => restartWithScope(t,true));
async function restartWithScope(t,readOnly) {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-restart-')));
  t.after(() => fs.rmSync(temp, { recursive:true, force:true }));
  const dir = fs.mkdtempSync(path.join(temp,'control-'));
  const root = fs.mkdtempSync(path.join(temp,'work-'));
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = String(server.address().port);
  await new Promise(resolve => server.close(resolve));
  const cli = (readOnly && stagedEntry('cliEntry')) || fileURLToPath(new URL('../bridge/windows-bridge-cli.mjs', import.meta.url));
  const args = ['--data-dir', dir, '--port', port];
  const options = isolatedCliOptions(dir);
  function command(name, ...flags) {
    const result = spawnSync(process.execPath, [cli, name, ...args, ...flags],
      { ...options, encoding:'utf8', timeout:8000 });
    assert.equal(result.status, 0, name);
    return JSON.parse(result.stdout);
  }
  for (const phase of readOnly ? ['initial', 'restart'] : ['initial', 'restart', 'legacy']) {
    const fresh = phase === 'initial';
    if (phase === 'legacy') {
      const file = path.join(dir, 'bridge-config.json');
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepEqual(config.workspaceRoots, [root]);
      delete config.fullAccess;
      persistStartupConfig(file, config);
    }
    const child = spawn(process.execPath, [cli, 'start', '--data-dir', dir, '--no-download',
      ...(fresh ? ['--port', port, '--mode', 'local', '--workspace', root, '--profile', 'restart-fixture'] : []),
      ...(fresh && readOnly ? ['--workspace-read-only'] : [])], options);
    const done = once(child, 'exit');
    let timer;
    try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Bridge startup timeout')), 12000);
        let output = '';
        child.stdout.on('data', chunk => {
          output += chunk;
          if (output.includes('"uiUrl"')) resolve();
        });
        done.then(() => reject(new Error('Bridge exited before ready')), reject);
      });
      const config = JSON.parse(fs.readFileSync(path.join(dir, 'bridge-config.json'), 'utf8'));
      assert.equal(config.openaiProfile, 'restart-fixture', phase);
      assert.equal(config.mode, 'local', phase);
      assert.equal(config.port, Number(port), phase);
      const status = command('status', '--workspace', root);
      assert.equal(status.tunnelMode, 'local');
      assert.equal(status.scopeCheck, 'matched');
      assert.equal(command('status').scopeCheck, 'request-required');
      assert.equal(status.paused, !fresh);
      assert.equal(status.workspace.matchesRequested, true);
      assert.equal(status.startupWorkspace.matchesRequested, true);
      assert.equal(status.workspaceAccess.mode,readOnly ? 'read-only' : 'read-write');
      assert.equal(status.workspaceAccess.canRead,fresh);
      assert.equal(status.workspaceAccess.canCreate,fresh && !readOnly);
      assert.equal(status.workspaceAccess.canOverwrite,fresh && !readOnly);
      if (readOnly) {
        assert.equal(status.workspace.workspaceReadOnly,true);
        assert.equal(status.startupWorkspace.workspaceReadOnly,true);
        const review = command('review-install','--workspace',root);
        assert.equal(review.nextStep,fresh ? 'official-not-selected':'bridge-paused');
        assert.deepEqual(review.workspace,{current:'read-only',startup:'read-only',requested:'matched'});
        assert.equal(review.paused,!fresh);
        assert.doesNotMatch(JSON.stringify(review),/ac-restart-|127\.0\.0\.1|oneClick|mcpUrl|tunnelDetail/);
      }
      if (fresh) {
        command('pause');
        assert.equal(command('status').paused, true);
      }
    } finally {
      clearTimeout(timer);
      child.kill('SIGKILL');
      await done;
    }
  }
}
test('failed startup saves preserve the previous scope and clean partial files', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-save-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file = path.join(dir, 'bridge-config.json');
  persistStartupConfig(file, {fullAccess:false, workspaceRoots:[dir]});
  const before = fs.readFileSync(file);
  const next = {fullAccess:false, workspaceRoots:[os.tmpdir()]};
  for (const op of ['writeFileSync','fsyncSync','renameSync']) {
    const io = Object.create(fs);
    io[op] = fd => {
      if (op === 'writeFileSync') fs.writeSync(fd, '{');
      throw new Error('private fixture');
    };
    assert.throws(() => persistStartupConfig(file, next, io), /^Error: bridge_config_save_failed$/);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(fs.readdirSync(dir), ['bridge-config.json']);
  }
  persistStartupConfig(file, next);
  assert.equal(defaultStartupWorkspace(file, next.workspaceRoots).matchesRequested, true);
});
test('status checks default login separately without applying requested roots', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-login-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file = path.join(dir, 'bridge-config.json');
  const inspect = () => defaultStartupWorkspace(file, [dir]);
  assert.deepEqual(inspect(), {mode:'full-access', rootCount:0, matchesRequested:false});
  fs.writeFileSync(file, '{');
  assert.deepEqual(inspect(), {mode:'unconfirmed', rootCount:null, matchesRequested:false});
  for (const [fullAccess, roots, match] of [[true,[dir],false],[false,[dir,os.tmpdir()],false],[false,[dir],true]]) {
    fs.writeFileSync(file, JSON.stringify({fullAccess,workspaceRoots:roots}));
    assert.equal(inspect().matchesRequested, match);
    assert.equal(JSON.stringify(inspect()).includes('ac-login-'), false);
  }
});
import { withLegacyRelease, parseBridgeCliArgs, resolveStartupConnection, resolveStartupScope, workspaceSnapshot } from '../bridge/windows-bridge-cli.mjs';
test('startup keeps each saved connection field unless explicitly overridden, including defaults', () => {
  const resolve = (saved, ...args) => resolveStartupConnection(parseBridgeCliArgs(['start', ...args]), saved);
  const defaults = {mode:'openai', port:39140, openaiProfile:'private-research'};
  const local = {mode:'local', port:45219, openaiProfile:'desk-2'};
  assert.deepEqual(resolve({}), defaults);
  assert.deepEqual(resolve({}, '--mode', 'auto'), defaults);
  assert.deepEqual(resolve(local), local);
  assert.deepEqual(resolve(local, '--mode', 'auto'), local);
  assert.deepEqual(resolve(local, '--mode', 'openai'), {...local, mode:'openai'});
  assert.deepEqual(resolve(local, '--port', '39140'), {...local, port:39140});
  for (const flag of ['--profile','--openai-profile']) {
    assert.deepEqual(resolve(local, flag, defaults.openaiProfile), {...local, openaiProfile:defaults.openaiProfile});
    assert.deepEqual(resolve(defaults, '--mode=local', '--port=45219', flag + '=desk-2'), local);
  }
  for (const mode of ['cloudflare','tailscale']) {
    assert.throws(() => resolve({mode}), /explicit_bridge_mode_required/);
    assert.equal(resolve({mode}, '--mode', 'auto').mode, mode);
    assert.equal(resolve(local, '--mode', mode).mode, mode);
  }
});
test('bad connection settings stop before overwriting configuration or consuming pairing input', async t => {
  const resolve = (saved, ...args) => resolveStartupConnection(parseBridgeCliArgs(['start', ...args]), saved);
  for (const port of [null, 0, 65536, 12.5, '39141']) assert.throws(() => resolve({port}), /invalid_bridge_port/);
  for (const mode of [null, '', 'other']) assert.throws(() => resolve({mode}), /invalid_bridge_mode/);
  for (const openaiProfile of [null, '', 'a/b', 'a'.repeat(50), {}]) {
    assert.throws(() => resolve({openaiProfile}), /invalid_profile_alias/);
  }
  for (const flag of ['--port', '--mode', '--profile', '--openai-profile=']) {
    assert.throws(() => resolve({}, flag), /invalid_/);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ac-invalid-start-'));
  t.after(() => fs.rmSync(dir,{recursive:true, force:true}));
  const file = path.join(dir,'bridge-config.json');
  const input = path.join(dir,'fixture.txt');
  persistStartupConfig(file,{mode:'local', port:65536});
  fs.writeFileSync(input,'fixture');
  const original = fs.readFileSync(file);
  const {runBridgeCli} = await import('../bridge/windows-bridge-cli.mjs');
  for (let i = 0; i < 2; i++) {
    await assert.rejects(runBridgeCli(['start','--data-dir',dir,'--paused','--no-download',
      '--pair-code-file',input], {exitOnFence:false}), /^Error: invalid_bridge_port$/);
    assert.deepEqual(fs.readFileSync(file), original);
    assert.equal(fs.existsSync(input), true);
    assert.equal(fs.existsSync(path.join(dir,'bridge-port.json')), false);
  }
});
test('status requires exact restricted workspace sets and never prints their names', () => {
  const root = process.cwd();
  const scoped = { fullAccess:false, workspaceRoots:[root] };
  assert.deepEqual(workspaceSnapshot(scoped, [root]), {mode:'restricted', rootCount:1, matchesRequested:true});
  assert.equal(workspaceSnapshot(scoped).matchesRequested, null);
  for (const state of [null, {...scoped,fullAccess:true}, {...scoped,workspaceRoots:[]},
    {...scoped,workspaceRoots:[root, root + '/private-fixture']}, {...scoped,workspaceRoots:['relative']}]) {
    const result = workspaceSnapshot(state, [root]);
    assert.equal(result.matchesRequested, false);
    assert.equal(JSON.stringify(result).includes('private-fixture'), false);
  }
});
test('restart retains restricted roots unless access mode is explicitly changed', () => {
  const saved = { fullAccess:false, workspaceRoots:[process.cwd()] };
  const scope = (...args) => resolveStartupScope(parseBridgeCliArgs(args), saved);
  assert.deepEqual(scope(), saved);
  const legacy = {workspaceRoots:saved.workspaceRoots};
  assert.deepEqual(resolveStartupScope(parseBridgeCliArgs([]), legacy), saved);
  assert.equal(resolveStartupScope(parseBridgeCliArgs([]), {...legacy,fullAccess:true}).fullAccess, true);
  assert.throws(() => resolveStartupScope(parseBridgeCliArgs([]), {workspaceRoots:null}), /invalid_workspace_scope/);
  assert.equal(scope('--full-access').fullAccess, true);
  assert.equal(scope('--workspace', 'other').fullAccess, false);
  const scoped = parseBridgeCliArgs(['--workspace', 'other']);
  assert.equal(resolveStartupScope(scoped, {}).fullAccess, false);
  assert.equal(resolveStartupScope(scoped, {fullAccess:true}).fullAccess, false);
  assert.equal(resolveStartupScope(parseBridgeCliArgs(['--workspace','other','--full-access']), {}).fullAccess, true);
  assert.notDeepEqual(scope('--workspace', 'other').workspaceRoots, saved.workspaceRoots);
  assert.throws(() => scope('--workspace', '--full-access'), /workspace_path_required/);
  assert.throws(() => scope('--workspace'), /workspace_path_required/);
  for (const bad of [null, [], {fullAccess:'false'}, {fullAccess:false},
    {fullAccess:false, workspaceRoots:['relative']}]) {
    assert.throws(() => resolveStartupScope(parseBridgeCliArgs([]), bad), /invalid_/);
  }
  assert.throws(() => resolveStartupScope(parseBridgeCliArgs(['--workspace-only']), {}), /invalid_workspace_scope/);
});
import { configureOrUpgradeOfficialProfile } from '../bridge/one-click-engine.mjs';
test('watchdog respects disabled and starting endpoints and drops stale restore results', async () => {
  const { runInNewContext } = await import('node:vm');
  const src = fs.readFileSync(new URL('../bridge/windows-bridge-cli.mjs', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('const runBootSelfCheckAndHeal ='), src.indexOf('bootHealTimer = setTimeout'));
  for (const state of ['disabled', 'starting', 'paused', 'changed', 'held']) {
    let attempts = 0, writes = 0, paused = false;
    const manager = {
      getState: () => ({enabled: state !== 'disabled', state: state === 'starting' ? state : 'stopped'}),
      async enable() {
        attempts++;
        if (state === 'paused') paused = true;
        if (state === 'changed') ctx.bootRestoreToken++;
        return {state:'running'};
      }
    };
    const ctx = { process:{env:{}}, publicEndpointManager:manager, publicEndpointInitialized:true,
      savedConfig:{publicEndpoint:{enabled:true}}, bootRestoreToken:0, bootHealInFlight:false,
      bridge:{security:{isPaused:()=>paused}, setPublicEndpoint(){ writes++; }},
      ensurePublicEndpointManager:()=>manager, boundPort:1, writeNonSecretConfig(){ writes++; },
      eventLog:{record(e){ assert.notEqual(e.level, 'warn'); }}, effectiveMode:'openai',
      effectiveProfile:'fixture', observeProfileHold:()=> 'profile_changed', sanitizeAuditString:String };
    const run = runInNewContext(body.slice(0, body.lastIndexOf('};') + 2) + 'runBootSelfCheckAndHeal', ctx);
    await run('watchdog');
    assert.equal(attempts, ['disabled','starting'].includes(state) ? 0 : 1);
    assert.equal(writes, state === 'held' ? 2 : 0);
    assert.equal(ctx.bootHealInFlight, false);
  }
});

test('console labels historical setup and prefers current holds without erasing action feedback', async () => {
  const { runInNewContext } = await import('node:vm');
  const src = fs.readFileSync(new URL('../bridge/streamable-http-server.mjs', import.meta.url), 'utf8');
  const render = runInNewContext(src.slice(src.indexOf('function profileHoldLabel('),
    src.indexOf('function renderStatus(')) + 'renderSetupNotice');
  const el = { textContent: '', dataset: {} };
  const status = { tunnelMode: 'openai', oneClick: {summary:'Passed', summaryZh:'通过'} };
  render(status, true, el);
  assert.equal(el.textContent, '上次自检：通过');
  status.tunnelHealth = {paused:true, profileHold:'profile_changed'};
  render(status, true, el);
  assert.match(el.textContent, /配置已变化/);
  status.security = {paused:true};
  render(status, false, el);
  assert.equal(el.textContent, 'Bridge paused');
  render({oneClick:status.oneClick}, false, el);
  assert.equal(el.textContent, 'Last check: Passed');
  el.textContent = 'Action failed';
  render(status, true, el);
  assert.equal(el.textContent, 'Action failed');
});

test('legacy status distinguishes selected and observed releases without changing readiness', async () => {
  const status = { tunnelMode: 'openai', security: { paused: false }, pid: 42 };
  const identity = { state: 'ReleaseObserved', pid: 42, port: 39140, releaseId: '5.6.0-abcdef123456' };
  const read = changes => withLegacyRelease(status, '.', 39140, async () => ({ ...identity, ...changes }));
  const observed = await read({});
  assert.deepEqual(observed, { ...status, runningReleaseId: identity.releaseId });
  assert.equal(bridgeRuntimeSnapshot(observed, 100, '5.11.1-abcdef123456').releaseMatches, false);
  for (const changes of [{ state: 'Unknown' }, { pid: 43 }, { port: 39141 }]) assert.equal(await read(changes), status);
  for (const item of [observed, { ...status, security: { paused: true } }, { ...status, tunnelMode: 'local' }]) {
    assert.equal(await withLegacyRelease(item, '.', 39140, assert.fail), item);
  }
});

import { observeProfileAgreement } from '../bridge/one-click-engine.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { observeProfileHold, discoverOfficialProfiles } from '../bridge/one-click-engine.mjs';
import { workspaceCheck } from '../bridge/windows-bridge-cli.mjs';
test('workspace check requires explicit agreement on both sides regardless of legacy ok', () => {
  const match = { mode: 'restricted', matchesRequested: true };
  const readOnly = { ...match, workspaceReadOnly: true };
  assert.equal(workspaceCheck(match, match, true), 'mismatch');
  assert.equal(workspaceCheck(readOnly, match, true), 'mismatch');
  assert.equal(workspaceCheck(match, readOnly, true), 'mismatch');
  assert.equal(workspaceCheck(readOnly, readOnly, true), 'matched');
  for (const [scope, expected] of [
    [{ mode: 'full-access', matchesRequested: null }, 'unrestricted'],
    [null, 'unconfirmed'],
    [{ ...match, matchesRequested: false }, 'mismatch'],
    [{ ...match, matchesRequested: null }, 'request-required'],
    [match, 'matched'],
  ]) {
    assert.equal(workspaceCheck(match, scope), expected);
    assert.equal(workspaceCheck(scope, match), expected);
  }
});

import { bridgeRuntimeSnapshot, withLegacyPollCheck, observeOfficialHold, setupDecision, setupGuidance, inspectSetupStatus } from '../bridge/windows-bridge-cli.mjs';

test('machine-readable setup decision does not equate reachability with client acceptance', () => {
  const status = { tunnelMode: 'openai', tunnelHealth: { checkedAt: 100, ready: true, healthy: true, reachable: true } };
  const code = (fields, hold) => setupDecision({ ...status, tunnelHealth: { ...status.tunnelHealth, ...fields } }, hold, 101).code;
  assert.equal(code({ paused:true, ambiguous:true }, 'profile_changed'), 'review-profile');
  assert.equal(setupDecision({ ...status, security:{paused:true} }, 'profile_changed', 101).code, 'bridge-paused');
  assert.equal(code({ checkedAt:0 }), 'refresh-observation');
  assert.equal(code({ ambiguous:true }), 'resolve-ambiguity');
  assert.equal(code({ pollRetrying:true }), 'wait-for-poll');
  for (const bad of [{ healthy:false }, { reachable:false }, { ready:'false' }]) assert.equal(code(bad), 'check-tunnel');
  assert.equal(code({}), 'verify-client-read');
});

test('held profiles skip supplemental poll checks for setup and status', async () => {
  const raw = { tunnelMode: 'openai', tunnelHealth: { profile: 'demo', ready: true } };
  assert.equal((await inspectSetupStatus(raw, () => 'profile_changed', assert.fail)).profileHold, 'profile_changed');
  assert.equal((await inspectSetupStatus(raw, () => null, () => 'checked')).status, 'checked');
  raw.tunnelHealth.profileHold = 'profile_changed';
  raw.tunnelHealth.checkedAt = 100;
  assert.equal(bridgeRuntimeSnapshot(raw, 101).tunnelObservation.ready, false);
  assert.equal((await inspectSetupStatus(raw, () => null, assert.fail)).status, raw);
});

test('setup guidance prioritizes user pause and trust before freshness or client checks', () => {
  const status = { tunnelMode: 'openai', tunnelHealth: { checkedAt: 100, ready: true, healthy: true } };
  const hint = (fields, hold = null) => setupGuidance({ ...status, tunnelHealth: { ...status.tunnelHealth, ...fields } }, hold, 101);
  assert.match(setupGuidance({ ...status, security: { paused: true } }, 'profile_changed'), /Bridge paused/);
  assert.match(hint({ ambiguous: true }, 'profile_changed'), /Configuration changed/);
  assert.match(hint({ profileHold: 'profile_changed' }), /Configuration changed/);
  assert.match(hint({ paused: true }), /pause state/);
  assert.match(hint({ checkedAt: 102 }), /No recent/);
  assert.match(hint({ ambiguous: true }), /duplicate/);
  assert.match(hint({ pollOverdue: true }), /poll delayed/);
  assert.match(hint({ healthy: false }), /not ready/);
  assert.match(hint({}), /read-only call/);
  assert.match(setupGuidance({ tunnelMode: 'local' }), /not selected/);
});

test('profile change overrides the last good poll before the supervisor pauses', () => {
  const health = {profile:'test', checkedAt:90, paused:false, ready:true, healthy:true, mcpState:'ready'};
  const status = {tunnelMode:'openai', tunnelHealth:health};
  const hold = observeOfficialHold(status, alias => alias === 'test' ? 'profile_changed' : null);
  assert.equal(hold, 'profile_changed');
  const current = bridgeRuntimeSnapshot(status, 100, null, hold).tunnelObservation;
  assert.equal(current.ready, false);
  assert.equal(current.healthy, false);
  assert.equal(current.mcpState, 'not_observed');
  assert.equal(current.paused, false);
  assert.equal(health.ready, true);
  assert.equal(observeOfficialHold({tunnelMode:'openai'}), 'unknown');
  assert.equal(observeOfficialHold({tunnelMode:'local'}, () => assert.fail()), null);
  assert.equal(observeOfficialHold(status, () => null), null);
});

test('canonical Bridge setup and native runtime exclude one another', async t => {
  const {acquireOfficialRuntimeLock} = await import('../native/desktop-commander/runtime-diagnostics.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'ac-native-lock-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const state = path.join(root,'AgentContinue','official-runtime.json');
  const lock = path.join(root,'AgentContinue','official-runtime.lock');
  const setup = ()=>configureOrUpgradeOfficialProfile({platform:'win32',profile:'test',
    env:{APPDATA:root,LOCALAPPDATA:root},dataDir:path.join(root,'data'),stateDir:path.join(root,'state'),
    tunnelId:'tunnel_synthetic',apiKey:'env:SYNTHETIC',spawnSync:()=>({status:1})});
  const release = acquireOfficialRuntimeLock(state);
  try {
    assert.throws(setup,/official_control_busy/);
    assert.deepEqual(fs.readdirSync(root),['AgentContinue']);
    assert.ok(fs.existsSync(lock));
  } finally { release(); }
  const sync = fs.fsyncSync;
  let checked = false;
  const hook = t.mock.method(fs,'fsyncSync',fd=>{
    assert.throws(()=>acquireOfficialRuntimeLock(state),/official_control_busy/);
    checked = true;
    sync(fd);
  });
  try { assert.equal(setup().ok,true); } finally { hook.mock.restore(); }
  assert.ok(checked);
  assert.equal(fs.existsSync(lock),false);
  acquireOfficialRuntimeLock(state)();
});

test('Bridge recovers a terminated native owner but preserves uncertain locks', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'ac-interrupted-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const state = path.join(root,'AgentContinue','official-runtime.json');
  const lock = path.join(root,'AgentContinue','official-runtime.lock');
  const setup = ()=>configureOrUpgradeOfficialProfile({platform:'win32',profile:'test',
    env:{APPDATA:root,LOCALAPPDATA:root},dataDir:path.join(root,'data'),stateDir:path.join(root,'state'),
    tunnelId:'tunnel_synthetic',apiKey:'env:SYNTHETIC',spawnSync:()=>({status:1})});
  const moduleUrl = new URL('../native/desktop-commander/runtime-diagnostics.mjs',import.meta.url);
  const child = spawnSync(process.execPath,['--input-type=module','-e',
    `import {acquireOfficialRuntimeLock} from ${JSON.stringify(moduleUrl.href)};
     acquireOfficialRuntimeLock(process.argv[1]); process.exit(23);`,state],
    {windowsHide:true,timeout:10000});
  assert.equal(child.status,23);
  const stale = fs.readFileSync(lock,'utf8');
  assert.equal(JSON.parse(stale).pid,child.pid);
  for (const raw of ['{', JSON.stringify({...JSON.parse(stale),pid:0}), 'x'.repeat(257)]) {
    fs.writeFileSync(lock,raw);
    assert.throws(setup,/official_control_busy/);
    assert.equal(fs.readFileSync(lock,'utf8'),raw);
    assert.equal(fs.existsSync(lock+'.recovery'),false);
  }
  fs.writeFileSync(lock,stale);
  fs.writeFileSync(lock+'.recovery','occupied');
  assert.throws(setup,/official_control_busy/);
  assert.equal(fs.readFileSync(lock+'.recovery','utf8'),'occupied');
  fs.unlinkSync(lock+'.recovery');
  assert.equal(setup().ok,true);
  assert.equal(fs.existsSync(lock),false);
  assert.equal(fs.existsSync(lock+'.recovery'),false);
});

test('profile publication preserves a foreign stage, concurrent creation and edits', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'ac-publish-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const target = path.join(root,'test.yaml');
  const stage = target + '.tmp.' + process.pid;
  const setup = ()=>configureOrUpgradeOfficialProfile({profile:'test',profileDir:root,
    stateDir:path.join(root,'state'),dataDir:path.join(root,'data'),platform:'win32',
    tunnelId:'tunnel_synthetic',apiKey:'env:SYNTHETIC',spawnSync:()=>({status:1})});
  fs.writeFileSync(stage,'foreign');
  assert.throws(setup,{code:'EEXIST'});
  assert.equal(fs.readFileSync(stage,'utf8'),'foreign');
  fs.unlinkSync(stage);
  const sync = fs.fsyncSync;
  for (const original of [null,JSON.stringify({control_plane:{tunnel_id:'tunnel_synthetic'}})]) {
    if (original !== null) fs.writeFileSync(target,original);
    const hook = t.mock.method(fs,'fsyncSync',fd=>{
      sync(fd);
      fs.writeFileSync(target,'another writer');
    });
    try { assert.throws(setup,/official_profile_changed_during_setup/); }
    finally { hook.mock.restore(); }
    assert.equal(fs.readFileSync(target,'utf8'),'another writer');
    assert.equal(fs.existsSync(stage),false);
  }
});

test('secondary bridge cannot stage files or rewrite the desktop profile', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-secondary-'));
  const saved = process.env.APPDATA;
  t.after(() => {
    if (saved === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = saved;
    fs.rmSync(root, {recursive:true, force:true});
  });
  process.env.APPDATA = root;
  const options = {platform:'win32', dataDir:path.join(root,'secondary'), profile:'test',
    tunnelId:'tunnel_synthetic', apiKey:'env:SYNTHETIC'};
  assert.throws(() => configureOrUpgradeOfficialProfile(options), /isolated_bridge_requires_separate_profile_dir/);
  assert.deepEqual(fs.readdirSync(root), []);
  const isolated = configureOrUpgradeOfficialProfile({...options, profileDir:path.join(root,'profiles'),
    stateDir:path.join(root,'state'), spawnSync:() => ({status:1})});
  assert.equal(isolated.ok, true);
  assert.equal(fs.existsSync(path.join(root,'tunnel-client')), false);
});

test('startup staging collision preserves all native snapshots and the foreign temp file', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-staging-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const dir = path.join(root, 'AgentContinue');
  fs.mkdirSync(dir);
  const profilePath = path.join(root, 'test.yaml');
  fs.writeFileSync(profilePath, 'fixture');
  const entry = {alias:'test', paused:false, profileSha256:'0'.repeat(64)};
  const files = ['runtime', 'tunnels', 'runtime-startup'].map(name => path.join(dir, 'official-' + name + '.json'));
  const initial = [entry, {entries:{test:entry}}, {format:'agent-continue-official-startup',
    version:1, enabled:true, profileSha256:entry.profileSha256}];
  files.forEach((file,i) => fs.writeFileSync(file, JSON.stringify(initial[i])));
  const read = () => files.map(file => JSON.parse(fs.readFileSync(file, 'utf8')));
  // Isolate native disk writes from Windows command validation on non-Windows CI.
  const source = fs.readFileSync(new URL('../bridge/one-click-engine.mjs', import.meta.url), 'utf8');
  const {runInNewContext} = await import('node:vm');
  let afterStage, duringValidation;
  const disk = {...fs, closeSync(fd) {
    fs.closeSync(fd);
    if (afterStage && fs.existsSync(collision)) afterStage();
  }};
  const sync = runInNewContext('(' + source.slice(source.indexOf('function syncNativeProfileShaIfUnpaused'),
    source.indexOf('function changesTunnelBinding')) + ')', {
    fs:disk, path, crypto:{createHash}, process:{pid:process.pid}, spawnSync:assert.fail,
    resolveProfileDir:()=>root, isRegularNonSymlinkFile:()=>true, isSafeRegularFile:()=>true,
    inspectOfficialProfile:()=>({}), isStrictBridgeManagedProfile:()=>{ duringValidation?.(); return true; }
  });
  const run = () => sync({alias:'test', profilePath, platform:'win32', mcpScript:'fixture',
    env:{APPDATA:root, LOCALAPPDATA:root}});
  const collision = files[2] + '.tmp.' + process.pid;
  fs.writeFileSync(collision, 'occupied');
  assert.equal(run(), false);
  assert.deepEqual(read(), initial);
  assert.equal(fs.readFileSync(collision, 'utf8'), 'occupied');
  fs.unlinkSync(collision);
  duringValidation = () => fs.writeFileSync(profilePath, 'changed during validation');
  assert.equal(run(), false);
  assert.deepEqual(read(), initial);
  assert.equal(fs.readdirSync(dir).length, 3);
  duringValidation = null;
  fs.writeFileSync(profilePath, 'fixture');
  afterStage = () => fs.writeFileSync(profilePath, 'concurrent edit');
  assert.equal(run(), false);
  assert.deepEqual(read(), initial);
  assert.equal(fs.readFileSync(profilePath, 'utf8'), 'concurrent edit');
  assert.equal(fs.readdirSync(dir).length, 3);
  fs.writeFileSync(profilePath, 'fixture');
  const paused = {entries:{test:{...entry, paused:true}}};
  afterStage = () => fs.writeFileSync(files[1], JSON.stringify(paused));
  assert.equal(run(), false);
  assert.deepEqual(read(), [entry, paused, initial[2]]);
  assert.equal(fs.readdirSync(dir).length, 3);
  afterStage = null;
  fs.writeFileSync(files[1], JSON.stringify(initial[1]));
  disk.renameSync = (from, to) => {
    fs.renameSync(from, to);
    if (to === files[0]) fs.writeFileSync(files[1], JSON.stringify(paused));
  };
  assert.equal(run(), false);
  assert.deepEqual(read(), [entry, paused, initial[2]]);
  assert.equal(fs.readdirSync(dir).length, 3);
  fs.writeFileSync(files[1], JSON.stringify(initial[1]));
  for (const failAt of files.slice(1)) {
    disk.renameSync = (from, to) => {
      if (to === failAt) throw Error('simulated publication failure');
      fs.renameSync(from, to);
    };
    assert.equal(run(), false);
    assert.deepEqual(files.map(file => fs.readFileSync(file,'utf8')), initial.map(x=>JSON.stringify(x)));
    assert.equal(fs.readdirSync(dir).length, 3);
  }
  disk.renameSync = (from, to) => {
    if (to === files[2]) {
      fs.writeFileSync(files[1], JSON.stringify(paused));
      throw Error('concurrent pause');
    }
    fs.renameSync(from, to);
  };
  assert.equal(run(), false);
  assert.deepEqual(read(), [entry, paused, initial[2]]);
  assert.equal(fs.readdirSync(dir).length, 3);
  disk.renameSync = fs.renameSync;
  files.forEach((file,i) => fs.writeFileSync(file, JSON.stringify(initial[i])));
  assert.equal(run(), true);
  const [runtime, registry, startup] = read();
  for (const record of [runtime, registry.entries.test, startup])
    assert.equal(record.profileSha256, createHash('sha256').update('fixture').digest('hex'));
});

test('profile diagnostics agree with discovery without updating trust', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-hold-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const env = { LOCALAPPDATA:root, APPDATA:root };
  const dir = path.join(root, 'tunnel-client');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(root, 'AgentContinue'));
  const file = path.join(dir, 'test.yaml');
  const runtime = path.join(root, 'AgentContinue', 'official-runtime.json');
  const original = 'tunnel_id: synthetic\n';
  const entry = { alias:'test', paused:false, profileSha256:createHash('sha256').update(original).digest('hex') };
  const check = expected => {
    assert.equal(observeProfileHold('test', env, 'win32'), expected);
    assert.equal(discoverOfficialProfiles({env, platform:'win32'})[0].paused, Boolean(expected));
    assert.equal(discoverOfficialProfiles({env, platform:'win32'})[0].profileHold, expected);
  };
  fs.writeFileSync(file, original);
  fs.writeFileSync(runtime, JSON.stringify(entry));
  check(null);
  fs.appendFileSync(file, '# changed\n');
  check('profile_changed');
  const compare = () => observeProfileAgreement('test', env, 'win32');
  assert.equal(compare(), null);
  const registry = path.join(root, 'AgentContinue', 'official-tunnels.json');
  fs.writeFileSync(registry, JSON.stringify({entries:{test:entry}}));
  assert.deepEqual(compare(), {recordsAgree:true, matchesRegistry:false, matchesRuntime:false});
  const startupFile = path.join(root, 'AgentContinue', 'official-runtime-startup.json');
  const snapshot = { format:'agent-continue-official-startup', version:1, enabled:true,
    profileSha256:entry.profileSha256.toUpperCase(), userSid:'not-for-output' };
  fs.writeFileSync(startupFile, JSON.stringify(snapshot));
  assert.deepEqual(compare().startup, {enabled:true, matchesRuntime:true, matchesFile:false});
  fs.writeFileSync(startupFile, JSON.stringify({...snapshot, profileSha256:'0'.repeat(64)}));
  assert.deepEqual(compare().startup, {enabled:true, matchesRuntime:false, matchesFile:false});
  fs.writeFileSync(startupFile, '{');
  assert.equal(compare().startup, null);
  check('profile_changed');
  fs.unlinkSync(startupFile);
  fs.writeFileSync(runtime, JSON.stringify({...entry, profileSha256:createHash('sha256').update(fs.readFileSync(file)).digest('hex')}));
  assert.deepEqual(compare(), {recordsAgree:false, matchesRegistry:false, matchesRuntime:true});
  check('profile_changed');
  fs.writeFileSync(file, original);
  assert.deepEqual(compare(), {recordsAgree:false, matchesRegistry:true, matchesRuntime:false});
  check('profile_changed');
  const {runOneClickSetupAndHeal} = await import('../bridge/one-click-engine.mjs');
  const before = fs.readFileSync(runtime,'utf8');
  for (const mode of ['bootVerifyOnly','backgroundRepair']) {
    const result = await runOneClickSetupAndHeal({env,platform:'win32',dataDir:root,profile:'test',
      [mode]:true,spawnSync:assert.fail});
    assert.equal(result.profileHold,'profile_changed');
    assert.equal(result.tunnelReady,false);
    assert.equal(result.doctor,null);
    assert.equal(fs.readFileSync(runtime,'utf8'),before);
  }
  fs.writeFileSync(runtime, JSON.stringify({...JSON.parse(before), paused:true}));
  check('pause_recorded');
  fs.writeFileSync(runtime, JSON.stringify(entry));
  check(null);
  assert.deepEqual(JSON.parse(fs.readFileSync(runtime)), entry);
  fs.writeFileSync(runtime, JSON.stringify({...entry, paused:true}));
  check('pause_recorded');
  assert.equal(compare(), null);
  fs.writeFileSync(runtime, '{');
  check('registry_invalid');
  assert.equal(compare(), null);
  assert.equal(observeProfileHold('../other', env, 'win32'), 'unknown');
});

test('multiple processes are not necessarily duplicates of this profile', () => {
  const tunnelHealth = {checkedAt:1, ambiguous:true, ready:true, processScope:'distinct_from_target'};
  const current = bridgeRuntimeSnapshot({tunnelHealth}, 2).tunnelObservation;
  assert.equal(current.processScope, 'distinct_from_target');
  assert.equal(current.ready, false);
  assert.equal(bridgeRuntimeSnapshot({tunnelHealth}, 40000).tunnelObservation.processScope, undefined);
  tunnelHealth.processScope = 'private-alias';
  assert.equal(bridgeRuntimeSnapshot({tunnelHealth}, 2).tunnelObservation.processScope, undefined);
  for (const count of [undefined, 1, 2]) {
    const snapshot = bridgeRuntimeSnapshot({tunnelHealth:{checkedAt:1, ambiguous:true, sameAliasProcessCount:count}});
    assert.equal(snapshot.tunnelObservation.sameProfileMultiple, count === undefined ? null : count > 1);
  }
});

test('pause or ambiguous ownership overrides green flags without probing', async () => {
  let probes = 0;
  for (const flag of ['paused', 'ambiguous', 'global']) {
    const status = { tunnelMode:'openai', security:{paused:flag === 'global'}, tunnelHealth:{
      profile:'test', checkedAt:25, paused:flag === 'paused', ambiguous:flag === 'ambiguous',
      ready:true, reachable:true, healthy:true, mcpState:'ready' } };
    const checked = await withLegacyPollCheck(status, () => { probes++; });
    const t = bridgeRuntimeSnapshot(checked, 100).tunnelObservation;
    assert.equal(t.ready, false);
    assert.equal(t.healthy, false);
    assert.equal(t.reachable, true);
    assert.equal(t.mcpState, 'not_observed');
    assert.equal(t.paused, flag !== 'ambiguous');
    assert.equal(t.ambiguous, flag === 'ambiguous');
  }
  assert.equal(probes, 0);
});

test('legacy poll evidence can downgrade HTTP readiness without changing source', async () => {
  const status = { tunnelMode:'openai', security:{paused:false}, tunnelHealth:{
    profile:'synthetic-test', checkedAt:25, ready:true, healthy:true } };
  const checked = await withLegacyPollCheck(status, async () => ({ready:true}), async () => ({pollOverdue:true}));
  assert.equal(checked.tunnelHealth.ready, false);
  assert.equal(status.tunnelHealth.ready, true);
});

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
    tunnelObservation: { checkedAt: 25, ageMs: 75, paused:false, ambiguous:false,
      pollRetrying:null, stdioActivity:null, stdioObservedAt:null, pollOverdue: null, ready: false, healthy: false,
      reachable: null, mcpState: 'not_observed' },
  });
});

test('wake does not reuse expired health before a fresh observation', () => {
  const snapshot = (checkedAt, paused = false) => bridgeRuntimeSnapshot({
    tunnelHealth: {checkedAt, paused, ready:true, healthy:true, reachable:true, mcpState:'ready'},
  }, 40000).tunnelObservation;
  assert.equal(snapshot(5000).ready, true);
  const old = snapshot(4999);
  assert.equal(old.stale, true);
  assert.equal(old.ready, null);
  assert.equal(old.healthy, null);
  assert.equal(old.reachable, null);
  assert.equal(old.mcpState, 'not_observed');
  assert.equal(snapshot(4999, true).ready, false);
  assert.equal(snapshot(40000).mcpState, 'ready');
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
  const id = '5.11.1-aaaaaaaaaaaa';
  const snapshot = other => bridgeRuntimeSnapshot({ runningReleaseId: id }, 100, other);
  assert.equal(snapshot(id).releaseMatches, true);
  assert.equal(snapshot('5.11.1-bbbbbbbbbbbb').releaseMatches, false);
  assert.equal(snapshot('private/path').selectedReleaseId, null);
  assert.equal(snapshot(null).releaseMatches, null);
  assert.equal(bridgeRuntimeSnapshot({}, 100, id).releaseMatches, null);
});
