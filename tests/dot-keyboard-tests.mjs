// Deterministic keyboard contracts, kept separate from the real ProseMirror
// and MV3/hidden-tab integration checks. Every prompt here is synthetic.
import assert from 'node:assert/strict';
import { freemem } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(process.env.EXTENSION_ROOT || path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const { pageAction } = await import(pathToFileURL(path.join(root, 'adapter.js')));
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH
  ? pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE_PATH)).href : 'playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.TEST_CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
const expectedUrl = 'https://chatgpt.com/dots/home';
const prompt = 'Keyboard submission regression\nSynthetic continuation only.';
const fixture = `<!doctype html><meta charset="utf-8"><style>
[contenteditable]{min-height:70px;border:1px solid;white-space:pre-wrap}.message-body{white-space:pre-wrap}
</style><main id="history">
<article class="message-row self" data-message-id="test~dot~old-user"><div class="message-body">Old synthetic request</div></article>
<article class="message-row" data-message-id="test~dot~old-assistant"><div class="message-body">Old synthetic reply</div></article>
</main><div data-composer-body><div data-composer-input>
<div data-composer-markdown contenteditable="true" role="textbox" aria-label="Message"></div>
</div><button aria-label="Send" type="button">Send</button></div><script>
window.fixture={keys:[],clicks:0,submissions:0,checks:0,allow:true,cancelAt:0,editAt:0,ignoreKeys:false,receipt:true,delay:0};
const editor=document.querySelector('[contenteditable]');
const button=document.querySelector('button');
function submit(){
  if(!editor.innerText.trim())return;
  const text=editor.innerText;fixture.submissions++;
  editor.replaceChildren();
  if(fixture.receipt)setTimeout(()=>{
    const row=document.createElement('article');row.className='message-row self';row.dataset.messageId='test~dot~new-'+fixture.submissions;
    const body=document.createElement('div');body.className='message-body';body.textContent=text;row.append(body);document.querySelector('#history').append(row);
  },fixture.delay);
}
button.addEventListener('click',()=>{fixture.clicks++;submit()});
for(const type of ['keydown','keyup'])editor.addEventListener(type,event=>{
  fixture.keys.push({type:event.type,key:event.key,code:event.code,keyCode:event.keyCode,ctrl:event.ctrlKey,meta:event.metaKey,alt:event.altKey,shift:event.shiftKey,bubbles:event.bubbles,composed:event.composed,trusted:event.isTrusted});
  if(type==='keydown'&&event.key==='Enter'&&event.ctrlKey&&!event.metaKey&&!event.altKey&&!event.shiftKey&&!fixture.ignoreKeys){event.preventDefault();submit()}
});
window.chrome={runtime:{sendMessage:async()=>{
  fixture.checks++;
  if(fixture.checks===fixture.cancelAt)fixture.allow=false;
  if(fixture.checks===fixture.editAt)editor.append(document.createTextNode(' human edit'));
  return {ok:true,allowed:fixture.allow};
}}};
</script>`;
let passed = 0;
let failed = 0;
async function scenario(name, run) {
  const context = await browser.newContext();
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: fixture }));
  const page = await context.newPage(); await page.goto(expectedUrl);
  const args = { expectedUrl, targetIdentity: 'test~dot', mode: 'send', prompt, sendMethod: 'ctrl-enter', runId: 'keyboard-regression', runDeadline: Date.now() + 3000, stopMarkers: [] };
  try { await run(page, args); passed++; console.log('PASS ' + name); }
  catch(error) { failed++; console.error('FAIL ' + name + ': ' + error.message); }
  finally { await context.close(); }
}
try {
  await scenario('Dot default submits one Ctrl+Enter sequence and never clicks Send', async(page,args)=>{
    const result=await page.evaluate(pageAction,args);
    assert.equal(result.status,'sent',result.message);
    const state=await page.evaluate(()=>fixture);
    assert.equal(state.clicks,0); assert.equal(state.submissions,1);
    assert.deepEqual(state.keys.map(k=>k.type),['keydown','keyup']);
    for(const key of state.keys){assert.equal(key.key,'Enter');assert.equal(key.code,'Enter');assert.equal(key.keyCode,13);assert.equal(key.ctrl,true);assert.equal(key.meta,false);assert.equal(key.alt,false);assert.equal(key.shift,false);assert.equal(key.bubbles,true);assert.equal(key.composed,true);assert.equal(key.trusted,false);}
  });
  await scenario('Dot Ctrl+Enter works when there is no Send button', async(page,args)=>{
    await page.evaluate(()=>document.querySelector('button').remove());
    const result=await page.evaluate(pageAction,args);
    assert.equal(result.status,'sent',result.message);
    assert.equal(await page.evaluate(()=>fixture.submissions),1);
  });
  await scenario('A disabled Send button does not block a valid keyboard handler', async(page,args)=>{
    await page.evaluate(()=>document.querySelector('button').disabled=true);
    const result=await page.evaluate(pageAction,args);
    assert.equal(result.status,'sent',result.message);
    assert.equal(await page.evaluate(()=>fixture.clicks),0);
  });
  await scenario('Explicit button strategy remains available without pressing keys', async(page,args)=>{
    const result=await page.evaluate(pageAction,{...args,sendMethod:'button'});
    assert.equal(result.status,'sent',result.message);
    assert.deepEqual(await page.evaluate(()=>[fixture.clicks,fixture.keys.length,fixture.submissions]),[1,0,1]);
  });
  await scenario('Force mode sends Ctrl+Enter while a typing indicator remains visible', async(page,args)=>{
    await page.evaluate(()=>{const t=document.createElement('div');t.className='typing-indicator';t.textContent='Working';document.body.append(t)});
    const result=await page.evaluate(pageAction,args);
    assert.equal(result.status,'sent',result.message);
    assert.equal(await page.evaluate(()=>fixture.clicks),0);
  });
  await scenario('Explicit wait mode still avoids typing and keyboard submission while busy', async(page,args)=>{
    await page.evaluate(()=>{const t=document.createElement('div');t.className='typing-indicator';t.textContent='Working';document.body.append(t)});
    const result=await page.evaluate(pageAction,{...args,waitForIdle:true});
    assert.equal(result.status,'busy');
    assert.deepEqual(await page.evaluate(()=>[fixture.keys.length,fixture.clicks,document.querySelector('[contenteditable]').textContent]),[0,0,'']);
  });
  await scenario('Pause immediately before submission sends no keys or clicks', async(page,args)=>{
    await page.evaluate(()=>fixture.cancelAt=3);
    const result=await page.evaluate(pageAction,args);
    assert.equal(result.status,'cancelled',result.message);
    assert.deepEqual(await page.evaluate(()=>[fixture.keys.length,fixture.clicks]),[0,0]);
  });
  await scenario('A text change immediately before keyboard submission is replaced and sent once', async(page,args)=>{
    await page.evaluate(()=>fixture.editAt=3);
    const result=await page.evaluate(pageAction,args);
    assert.equal(result.status,'sent',result.message);
    assert.equal(await page.evaluate(()=>document.querySelector('[contenteditable]').innerText),'');
    assert.deepEqual(await page.evaluate(()=>[fixture.keys.length,fixture.clicks,fixture.submissions]),[2,0,1]);
  });
  await scenario('Ignored synthetic keys are unconfirmed and never fall back to a click', async(page,args)=>{
    await page.evaluate(()=>fixture.ignoreKeys=true);
    const result=await page.evaluate(pageAction,{...args,runDeadline:Date.now()+800});
    assert.equal(result.status,'unknown',result.message);
    assert.deepEqual(await page.evaluate(()=>[fixture.keys.length,fixture.clicks,fixture.submissions]),[2,0,0]);
    assert.equal(await page.evaluate(()=>!!document.querySelector('[contenteditable]').textContent),true);
  });
  await scenario('A cleared editor without a new message remains unconfirmed, without duplicate actions', async(page,args)=>{
    await page.evaluate(()=>fixture.receipt=false);
    const result=await page.evaluate(pageAction,{...args,runDeadline:Date.now()+800});
    assert.equal(result.status,'unknown',result.message);
    assert.deepEqual(await page.evaluate(()=>[fixture.keys.length,fixture.clicks,fixture.submissions]),[2,0,1]);
  });
  await scenario('Delayed message acknowledgement confirms the same keyboard attempt once', async(page,args)=>{
    await page.evaluate(()=>fixture.delay=300);
    const result=await page.evaluate(pageAction,args);
    assert.equal(result.status,'sent',result.message);
    assert.deepEqual(await page.evaluate(()=>[fixture.keys.length,fixture.clicks,fixture.submissions]),[2,0,1]);
  });
  await scenario('Self-check never emits keyboard events or changes the editor', async(page,args)=>{
    const result=await page.evaluate(pageAction,{...args,mode:'check'});
    assert.equal(result.status,'ready',result.message);
    assert.deepEqual(await page.evaluate(()=>[fixture.keys.length,fixture.clicks,document.querySelector('[contenteditable]').textContent]),[0,0,'']);
  });
  // Opt in explicitly: six independent renderers would skew timing on small CI runners.
  if (process.env.TEST_DOT_LOAD === '1') {
    assert.ok(freemem() >= 3 * 1024 ** 3, 'Defer six-page load test until at least 3 GiB are available');
    const totals = [];
    await Promise.all(Array.from({ length: 6 }, (_, index) =>
      scenario('Concurrent Dot keyboard session ' + index, async (page, args) => {
        await page.evaluate(() => {
          chrome.runtime.id = 'offline-load';
          fixture.delay = 650;
          fixture.inputs = 0;
          editor.addEventListener('input', () => fixture.inputs++);
          const history = document.querySelector('#history');
          for (let i = 0; i < 1000; i++) {
            const row = history.children[i % 2].cloneNode(true);
            row.dataset.messageId = 'test~dot~history-' + i;
            history.append(row);
          }
          fixture.maxLongTaskMs = 0;
          new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
              fixture.maxLongTaskMs = Math.max(fixture.maxLongTaskMs, entry.duration);
            }
          }).observe({ type: 'longtask' });
        });
        await page.addScriptTag({ path: path.join(root, 'content.js') });
        for (let round = 1; round <= 3; round++) {
          const runId = 'synthetic-' + index + '-' + round;
          const text = (runId + ' | ' + 'long line '.repeat(9) + '\n\n').repeat(320) + 'end';
          const result = await page.evaluate(pageAction, { ...args, runId, prompt: text,
            persistentDelivery: true, runDeadline: Date.now() + 60000 });
          const { counters, timings } = result.diagnosticProgress;
          const receipt = await page.evaluate(() => {
            const latest = document.querySelector('#history article:last-child .message-body');
            const inputs = fixture.inputs;
            fixture.inputs = 0;
            return { inputs, text: latest.textContent, sends: fixture.submissions,
              clicks: fixture.clicks, longMs: fixture.maxLongTaskMs };
          });
          assert.equal(result.status, 'sent', result.diagnosticCode);
          assert.ok(receipt.text === text, 'wrong or incomplete receipt in ' + runId);
          assert.equal(receipt.sends, round);
          assert.equal(receipt.clicks, 0);
          assert.equal(counters.dispatchAttempts, 1);
          assert.ok(counters.batchedChunks > 0);
          assert.equal(receipt.inputs, counters.textChunks);
          totals.push({ inputs: receipt.inputs, writeMs: timings.maxDomWriteMs, longMs: receipt.longMs });
        }
      })));
    console.log('Offline Dot load', {
      turns: totals.length, inputs: totals.reduce((n, t) => n + t.inputs, 0),
      longestWriteMs: Math.round(Math.max(0, ...totals.map(t => t.writeMs))),
      longestTaskMs: Math.max(0, ...totals.map(t => t.longMs)),
    });
    assert.equal(totals.length, 18);
  }
  console.log(`\n${passed}/${passed+failed} Dot keyboard scenarios passed.`);
  if(failed)process.exitCode=1;
} finally {await browser.close();}
