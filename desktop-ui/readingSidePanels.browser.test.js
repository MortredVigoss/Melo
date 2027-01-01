import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {launchTestChrome} from '../src/testSupport/testChrome.js';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {reserveTaskOperation} from '../src/services/task/operationLedger.js';
import {createExecutionRecorder} from '../src/services/chat/executionScenes.js';

const proof=process.env.MELO_PANEL_PROOF;
const chatId='layout-receipts', runId='layout-changes';
const widths=[[1080,720],[880,640],[800,500],[1440,900],[680,700],[601,700],[600,700],[480,760],[390,720],[560,540]];
const draft='请保留当前的输入和光标位置';
let home, server, exited, browser, base;
test.before(async()=>{
  home=await mkdtemp(join(tmpdir(),'melo-side-panels-'));
  if(proof)await mkdir(proof,{recursive:true});
  const work=join(home,'workspaces','chats',chatId);
  await mkdir(work,{recursive:true});
  await mkdir(join(home,'desktop'));
  const run=createExecutionRecorder({home,chatId,runId},'核对离线缓存的读取逻辑');
  run.event({kind:'operation',id:'op',module:'tools',name:'file_edit',status:'completed',
    change:{path:'src/cache.js',kind:'replacement',before:'const ttl = 0;',after:'const ttl = 300;'}});
  await run.finish('completed',{id:'answer'});
  await writeFile(join(work,'notes.md'),'# 缓存策略\n读取前检查有效期。\n超时后重新加载。\n');
  const receipt={outcome:'uncertain',operationId:'61cb4d97-5357-4435-af23-52ea465eef4d',published:true,path:'notes.md',recoveryPath:'.melo-publish-60be046d-ac2b-4fc5-b430-cac4c6d7b228.tmp'};
  const task={id:'old-task',title:'待核对的任务',owner:'main',status:'blocked',acceptance:{
    tools:[{toolName:'file_edit',ok:false,...receipt}],
    criteria:[{id:'files',label:'核对原件',checked:true},{id:'goal',label:'核对执行结果',checked:false}]}};
  const ticket=reserveTaskOperation({home,taskId:task.id,tool:{id:'file_edit',requiresPermission:true},args:{path:'notes.md'},workspacePath:work});
  ticket.finish({ok:false,error:'FILE_OUTCOME_UNKNOWN',meta:receipt});
  await writeFile(join(home,'desktop','state.json'),JSON.stringify({
    tasks:[task],
    chats:[{id:chatId,source:'desktop',mode:'chat',agentId:'main',title:'离线缓存与同步',messages:[
      {id:'q',role:'user',content:'帮我看一下缓存策略，说明改动。'},
      {id:'answer',role:'assistant',metadata:{runId},content:'已将缓存有效期设为五分钟。<cite src="notes.md" lines="2-3">读取前检查有效期。</cite>\n\n更新前先读取上次成功保存的结果，超过有效期再重新加载。\n\n'+'```js\nconst key = "'+'sample-'.repeat(80)+'";\n```'},
    ]}],chatRuns:[{chatId,runId,status:'completed',createdAt:new Date().toISOString()}],
    settings:{activeView:'chat',selectedChatId:chatId,localPreferences:{interfaceLanguage:'zh-CN'}},
  }));
  server=spawn(process.execPath,['src/server.js','--host','127.0.0.1','--port','0'],{
    env:{...process.env,MELO_HOME:home,MELO_TEST_MODE:'1',MELO_DREAMING_ENABLED:'0',MELO_MEMORY_RUNTIME:'0'},stdio:['ignore','pipe','ignore']});
  exited=once(server,'exit');
  base=await new Promise((accept,reject)=>{
    let log='';
    const timer=setTimeout(()=>reject(Error('Local fixture startup timeout')),20000);
    server.once('exit',()=>{clearTimeout(timer);reject(Error('Fixture exited'));});
    server.stdout.on('data',b=>{
      log+=b;
      const match=log.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/);
      if(match){clearTimeout(timer);accept(match[1]);}
    });
  });
  browser=await launchTestChrome(chromium);
});
test.after(async()=>{
  await browser?.close();
  if(server){
    const timer=setTimeout(()=>server.kill('SIGKILL'),5000);
    server.kill('SIGTERM');
    await exited; clearTimeout(timer);
  }
  if(home)await rm(home,{recursive:true,force:true});
});
async function open(t,mode) {
  const request=await fetch(base+'/api/settings',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({selectedChatId:chatId,activeView:'chat',activeMode:mode})});
  assert.equal(request.status,200);
  const page=await browser.newPage({viewport:{width:1080,height:720},reducedMotion:'reduce'});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  t.after(async()=>{await page.close();assert.deepEqual(errors,[]);});
  page.setDefaultTimeout(8000);
  await page.goto(base);
  await page.locator('#composer').waitFor();
  if(!(await page.locator('.message.assistant').isVisible())) {
    const chat=page.locator('[data-action=open-chat][data-chat-id="'+chatId+'"]');
    if (!await chat.isVisible()) await page.locator('[data-action=neural-group][data-group=chat]').click();
    await chat.click();
  }
  await page.locator('.message.assistant').waitFor();
  await page.locator('#composer').fill(draft);
  return page;
}
async function layout(page,selector,name){
  await page.locator(selector).waitFor();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const result=await page.evaluate(selector=>{
    const rect=el=>{const r=el.getBoundingClientRect();return [r.left,r.top,r.right,r.bottom].map(Math.round);};
    const rail=document.querySelector('.reading-sidebar');
    const side=document.querySelector(selector);
    const input=document.querySelector('#composer');
    const composer=input.closest('.composer-shell');
    const content=document.querySelector('.code-reading,.chat-thread .thread-scroll-region');
    const reachable=el=>{
      const r=el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
    };
    return {rail:rect(rail),panel:rect(side),composer:rect(composer),reading:rect(content),
      inputActive:reachable(input),sendActive:reachable(composer.querySelector('.composer-actions [type=submit]')),draft:input.value, width:innerWidth,height:innerHeight,
      overflow:content.scrollWidth-content.clientWidth, panelOverflow:side.scrollWidth-side.clientWidth};
  },selector);
  if(proof){
    await page.screenshot({path:join(proof,name+'-'+result.width+'.png')});
    await writeFile(join(proof,name+'-'+result.width+'.json'),JSON.stringify(result));
  }
  const detail=name+JSON.stringify(result);
  if(name==='citation'){
    const body=await page.locator('.citation-drawer-body').boundingBox();
    assert.ok(body.height>=48,detail);
  }
  const {panel,reading,composer,rail,width,height}=result;
  for(const rect of [panel,reading,composer]){
    assert.ok(rect[0]>=rail[2]-1 && rect[2]<=width+1 && rect[3]<=height+1,detail);
    assert.ok(rect[2]>rect[0]+120 && rect[3]>=rect[1]+60,detail);
  }
  const alongside=width>600;
  for(const rect of [reading,composer]) {
    assert.ok(alongside ? rect[2]<=panel[0]+1 : rect[3]<=panel[1]+1,detail);
    const middle=(rail[2]+(alongside?panel[0]:width))/2;
    assert.ok(Math.abs((rect[0]+rect[2])/2-middle)<18,detail);
  }
  assert.equal(result.draft,draft,detail);
  assert.ok(result.inputActive && result.sendActive,detail);
  assert.ok(result.overflow<=1 && result.panelOverflow<=1,detail);
}
for(const mode of ['code','changes','citation']){
  test(mode+' gives the conversation its own space and releases it on close',{timeout:90000},async t=>{
    const page=await open(t,mode==='code'?'code':'chat');
    const main=page.locator('.code-main,.chat-thread').first();
    const toggle=page.locator('[data-action=toggle-code-inspector]');
    if(mode==='code' && await toggle.getAttribute('aria-expanded')==='true')await toggle.click();
    const initial=await main.boundingBox();
    let selector,close;
    if(mode==='code'){
      await toggle.click(); selector='.code-sidebar:not([hidden])';close='[data-action=close-code-inspector]';
    } else if(mode==='changes'){
      const changes=page.locator('.message.assistant .change-record');
      await changes.locator(':scope > summary').click();
      await changes.locator('.file-record > summary').click();
      selector='.change-host:popover-open'; close='[data-dismiss-change]';
    } else {
      await page.locator('[data-cite-pill]').first().click();
      selector='.citation-drawer.is-open .citation-drawer-panel'; close='.citation-drawer-close';
    }
    for(const [width,height] of widths){
      await page.setViewportSize({width,height});
      await layout(page,selector,mode);
    }
    await page.setViewportSize({width:1080,height:720});
    await page.locator(close).click();
    await page.locator(selector).waitFor({state:'hidden'});
    await page.waitForFunction(({width})=>Math.abs(document.querySelector('.code-main,.chat-thread').getBoundingClientRect().width-width)<2,initial);
    assert.equal(await page.locator('#composer').inputValue(),draft);
  });
}

test('previews share one track and preserve the mounted workspace and draft',async t=>{
  const page=await open(t,'code');
  const toggle=page.locator('[data-action=toggle-code-inspector]');
  if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();
  const side=page.locator('.code-sidebar');
  const pill=page.locator('[data-cite-pill]').first();
  const citation=page.locator('.citation-drawer.is-open');
  const change=page.locator('.change-host:popover-open');
  const record=page.locator('.message.assistant .change-record');
  await record.locator(':scope > summary').click();
  const file=record.locator('.file-record > summary');
  await file.click();
  await change.waitFor();
  await side.waitFor({state:'hidden'});
  await pill.click();
  await citation.waitFor();
  await change.waitFor({state:'hidden'});
  await file.click();
  await change.waitFor();
  await citation.waitFor({state:'hidden'});
  await page.keyboard.press('Escape');
  await side.waitFor();
  await pill.click();
  await citation.waitFor();
  await toggle.click();
  await side.waitFor();
  await citation.waitFor({state:'hidden'});
  assert.equal(await page.locator('#composer').inputValue(),draft);
});

test('a late source cannot replace a new preview or persist into another view',async t=>{
  const page=await open(t,'chat');
  const pill=page.locator('[data-cite-pill]').first();
  const drawer=page.locator('.citation-drawer.is-open');
  await page.evaluate(async()=>{
    const {installCitationDrawer}=await import('/viz/citationRenderer.js');
    installCitationDrawer({fetchPreview:({filePath})=>filePath==='notes.md'
      ? new Promise(resolve=>{window.completeOldPreview=()=>resolve({content:'old'});})
      : Promise.resolve({content:'current'})});
  });
  await pill.click();
  await drawer.waitFor();
  await pill.evaluate(button=>{button.dataset.citeSrc='second.md';});
  await pill.click();
  const row=drawer.locator('.citation-drawer-linebody');
  assert.equal(await row.textContent(),'current');
  await page.evaluate(()=>window.completeOldPreview());
  assert.equal(await row.textContent(),'current');
  await page.locator('.atomic-button').click();
  const room=page.locator('#execution-war-room');
  await room.waitFor();
  await drawer.waitFor({state:'hidden'});
  await room.locator('[data-war-close]').click();
  await pill.click();
  await drawer.waitFor();
  await page.locator('.reading-sidebar [data-action=neural-overview]').click();
  await drawer.waitFor({state:'hidden'});
  await page.locator('.reading-shell.is-overview').waitFor();
});

test('legacy task without a run id keeps its saved checks and offers review without releasing an uncertain write',async t=>{
  const page=await open(t,'code');
  const toggle=page.locator('[data-action=toggle-code-inspector]');
  if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();
  assert.equal(await page.locator('[data-task-check="old-task"][data-criterion=files]').isChecked(),true);
  assert.equal(await page.locator('[data-task-check="old-task"][data-criterion=goal]').isChecked(),false);
  await page.locator('[data-action=task-operations][data-task-id="old-task"]').click();
  await page.locator('p').filter({hasText:'61cb4d97-5357-4435-af23-52ea465eef4d .melo-publish-60be046d-ac2b-4fc5-b430-cac4c6d7b228.tmp'}).waitFor();
  assert.equal(await page.locator('[data-action=task-operation-retry]').count(),0);
});

test('attachment picker rejects a whole overflow batch and preserves draft and earlier selections',async t=>{
  const page=await open(t,'chat');
  const input=page.locator('#composer-attachment-input');
  assert.equal(await input.evaluate(el=>el.multiple),true);
  const composer=page.locator('#composer');
  const chips=page.locator('.composer-attachment-list .composer-attachment-chip');
  const notice=page.locator('[data-page-notice][role=alert]');
  const files=(await page.evaluate(()=>{
    const canvas=document.createElement('canvas');
    canvas.width=canvas.height=12;
    const ctx=canvas.getContext('2d');
    return Array.from({length:9},(_,index)=>{
      ctx.fillStyle='hsl('+index*37+' 70% 40%)';
      ctx.fillRect(0,0,canvas.width,canvas.height);
      return canvas.toDataURL('image/png').split(',')[1];
    });
  })).map((png,index)=>({name:'local-'+index+'.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')}));
  const snapshot=()=>chips.evaluateAll(items=>items.map(item=>({
    name:item.querySelector('.composer-attachment-label').textContent,
    id:item.querySelector('[data-attachment-id]').dataset.attachmentId,
  })));
  async function expectRefusal(previous){
    await notice.waitFor();
    assert.match(await notice.textContent(),/8/);
    assert.deepEqual(await snapshot(),previous);
    assert.equal(await composer.inputValue(),draft);
    await notice.locator('button').click();
    await notice.waitFor({state:'detached'});
  }
  async function menuPick(batch){
    await page.locator('[data-action=toggle-composer-attachment-menu]').click();
    const [chooser]=await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('[data-action=pick-composer-attachment][data-accept="image/*"]').click(),
    ]);
    assert.equal(chooser.isMultiple(),true);
    await chooser.setFiles(batch);
  }

  await input.setInputFiles(files);
  await expectRefusal([]);
  await input.setInputFiles(files.slice(0,2));
  await chips.nth(1).waitFor();
  const initial=await snapshot();
  assert.deepEqual(initial.map(row=>row.name),files.slice(0,2).map(file=>file.name));
  assert.equal(await composer.inputValue(),draft);

  // The menu clones the picker. A later over-limit selection must not
  // append its first six items or replace the two existing identities.
  await menuPick(files.slice(2));
  await expectRefusal(initial);
  await menuPick(files.slice(2,8));
  await chips.nth(7).waitFor();
  const full=await snapshot();
  assert.deepEqual(full.slice(0,2),initial);
  assert.deepEqual(full.map(row=>row.name),files.slice(0,8).map(file=>file.name));
  assert.equal(new Set(full.map(row=>row.id)).size,8);
  assert.equal(await composer.inputValue(),draft);
  await input.setInputFiles(files.slice(8));
  await expectRefusal(full);
});
