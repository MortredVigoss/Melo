import { chromium } from 'playwright-core';
import { launchTestChrome } from '../src/testSupport/testChrome.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir,writeFile,mkdtemp } from 'node:fs/promises';
import {resolve,join} from 'node:path';
import assert from 'node:assert/strict';
const dir=resolve('.tmp/settings-design-check');await mkdir(dir,{recursive:true});const home=await mkdtemp(join(dir,'home-'));await mkdir(join(home,'desktop'));
await writeFile(join(home,'desktop/state.json'),JSON.stringify({chats:[{id:'fixture-chat',source:'desktop',title:'交互验收',agentId:'main',messages:[{id:'user-msg',role:'user',content:'验收',createdAt:new Date().toISOString()},{id:'assistant-msg',role:'assistant',content:'原角色的历史回复',createdAt:new Date().toISOString(),metadata:{agent:{id:'main',name:'Main agent'}}}]}],settings:{activeView:'settings'}}));
await writeFile(join(home,'config.json'),JSON.stringify({smartRouting:{revision:0,defaultMode:'smart',allowCrossConnection:true,allowEscalation:true,tiers:{light:[],standard:[],strong:[]}}}));
// Exercise the saved model connection and the production delivery check over
// loopback. Sending one free-text answer to both requests gives the checker
// invalid JSON and lets a draft flash on screen before the final message.
const narrowPrompt = '窄屏真实点击发送验收';
const narrowReply = 'fixture response';
const modelCalls = [];
const model = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(404).end();
    return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body;
  try { body = JSON.parse(raw); }
  catch { res.writeHead(400).end('Invalid model request JSON'); return; }
  if (!Array.isArray(body?.messages)) { res.writeHead(422).end('Model request is missing messages'); return; }
  const checking = body.messages.some(message => message?.role === 'system' && typeof message.content === 'string' && message.content.includes("You are Melo's task completion checker"));
  let content = narrowReply;
  const userInput = body.messages.findLast(message => message?.role === 'user')?.content;
  if (!checking && !JSON.stringify(userInput ?? '').includes(narrowPrompt)) {
    res.writeHead(422).end('Unexpected input to the narrow-screen model');
    return;
  }
  if (checking) {
    let review;
    try { review = JSON.parse(userInput); }
    catch { res.writeHead(422).end('Invalid completion-check JSON'); return; }
    if (review?.goal !== narrowPrompt || review.candidate !== narrowReply) {
      res.writeHead(422).end('Unexpected goal or candidate in the completion check');
      return;
    }
    content = JSON.stringify({
      decision: 'complete', turnKind: 'answer', reasonType: 'self_contained',
      reason: 'The reply acknowledges the received test message.', nextStep: '', evaluationValid: true, needsEvaluation: false,
      requirements: [{ text: 'Acknowledge receipt of the narrow-screen test message', kind: 'response', status: 'met', evidenceIds: [] }],
    });
  }
  modelCalls.push(checking ? 'check' : 'answer');
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) + '\n\ndata: [DONE]\n\n');
  } else {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
  }
});
model.listen(0, '127.0.0.1');
await once(model, 'listening');
const modelUrl = 'http://127.0.0.1:' + model.address().port + '/v1';
const child=spawn(process.execPath,['src/server.js','--host','127.0.0.1','--port','0'],{env:{...process.env,MELO_HOME:home,MELO_TEST_MODE:'1',MELO_MOCK_RESPONSE:'',MELO_DREAMING_ENABLED:'0',MELO_MEMORY_RUNTIME:'0',MELO_CDP_ENABLED:'false'},stdio:['ignore','pipe','pipe']});
let logs='',browser;child.stderr.on('data',b=>logs+=b);const closed=once(child,'exit');
try {
 const base=await new Promise((resolve,reject)=>{const t=setTimeout(()=>reject(new Error(logs)),15000);child.stdout.on('data',b=>{logs+=b;const m=logs.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(t);resolve(m[1]);}});child.once('exit',()=>{clearTimeout(t);reject(new Error(logs));});});
 const post=async(path,body)=>{const res=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});if(!res.ok)throw new Error(await res.text());return res.json();};
 const bootstrap=async(options)=>{const r=await fetch(base+'/api/bootstrap',options);return r.json();};
 const created=await post('/api/agents/create-custom',{});const custom=created.customize.agents.find(a=>a.isCustom).id;
 await post('/api/agents/update',{agentId:custom,patch:{name:'验收角色',description:'修改前描述',rolePrompt:'使用简短中文回复'}});
 await post('/api/settings',{activeView:'settings'});
 browser=await launchTestChrome(chromium);const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));

 const out={};
 async function expandNavigation(id){
   const toggle=page.locator(`.reading-sidebar [data-group="${id}"]`);
   if(await toggle.getAttribute('aria-expanded')!=='true') await toggle.click();
   assert.equal(await toggle.getAttribute('aria-expanded'),'true');
 }
 async function go(settings){await post('/api/settings',settings);await page.reload();await page.locator('#app').waitFor();await page.waitForTimeout(900);}
 await page.goto(base);await page.locator('.local-settings').waitFor();
 await page.locator('[data-action=settings-edit]').click();await page.locator('[name=localName]').fill('未保存昵称');let dialogs=0;page.on('dialog',async d=>{dialogs++;await d.dismiss();});await page.reload({timeout:2000}).catch(e=>{if(dialogs!==1)throw e;});await page.locator('[name=localName]').waitFor();out.reloadDraft={dialogs,value:await page.locator('[name=localName]').inputValue()};
 assert.equal(out.reloadDraft.dialogs,1);assert.equal(out.reloadDraft.value,'未保存昵称');await page.locator('[data-action=settings-cancel]').click();
 await go({activeView:'agent',selectedAgentId:custom});
 const form=page.locator('form[data-form=agent-profile-update]').first();await form.locator('[data-action=form-settings-edit]').click();
 await form.locator('.agent-capabilities > summary').click();
 const toolsInput=form.locator('[name=cap_readFiles]');out.roleDraft={before:await toolsInput.isChecked()};
 await form.locator('[name=description]').fill('未保存的描述');await toolsInput.setChecked(!out.roleDraft.before);out.roleDraft.edited=await toolsInput.isChecked();
 await expandNavigation('agents');
 await page.locator('.reading-sidebar [data-action=select-agent-profile][data-agent-id=main]').click();await page.waitForTimeout(500);
 await page.locator(`.reading-sidebar [data-action=select-agent-profile][data-agent-id="${custom}"]`).click();await page.waitForTimeout(500);
 out.roleDraft.returned=await toolsInput.isChecked();out.roleDraft.description=await form.locator('[name=description]').inputValue();out.roleDraft.status=await form.locator('.settings-edit-toolbar').getAttribute('data-edit-status');
 assert.equal(out.roleDraft.returned,out.roleDraft.edited);assert.equal(out.roleDraft.description,'未保存的描述');
 await form.locator('[data-action=form-settings-save]').click();await form.locator('[data-edit-status=saved]').waitFor();assert.equal((await bootstrap()).customize.agents.find(a=>a.id===custom).capabilities.readFiles,out.roleDraft.edited);
 await page.screenshot({path:join(dir,'role-draft.png')});
 await form.locator('[data-action=form-settings-edit]').click();await toolsInput.setChecked(!out.roleDraft.edited);await form.locator('[data-action=form-settings-cancel]').click();assert.equal(await toolsInput.isChecked(),out.roleDraft.edited);
 await go({activeView:'model'});
 await page.locator('.model-default-settings>summary').click();
 const defaults=page.locator('[data-form=default-model-config]'),modelSelect=defaults.locator('[name=model]');
 assert.equal(await modelSelect.isDisabled(),true);
 assert.ok((await modelSelect.locator('option').allTextContents()).some(s=>s.includes('Astra 6')));
 await defaults.locator('[data-action=form-settings-edit]').click();await modelSelect.selectOption('gpt-6-astra');
 assert.equal((await bootstrap()).settings.config.model,'gpt-6.1-sol','draft must not autosave');
 await page.route('**/api/settings/model',route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'fixture save unavailable'})}),{times:1});
 await defaults.locator('[data-action=form-settings-save]').click();await defaults.locator('[data-edit-status=error]').waitFor();
 assert.equal(await modelSelect.inputValue(),'gpt-6-astra','failed save keeps the selected model');
 await defaults.locator('[data-action=form-settings-save]').click();await defaults.locator('[data-edit-status=saved]').waitFor();
 assert.equal((await bootstrap()).settings.config.model,'gpt-6-astra');assert.equal(await modelSelect.isDisabled(),true);
 await go({activeView:'model'});await page.locator('.model-default-settings>summary').click();assert.equal(await modelSelect.inputValue(),'gpt-6-astra');
 await defaults.locator('[data-action=form-settings-edit]').click();await modelSelect.selectOption('gpt-6.1-sol');
 await defaults.locator('[data-action=form-settings-cancel]').click();assert.equal(await modelSelect.inputValue(),'gpt-6-astra');
 await page.setViewportSize({width:390,height:844});await modelSelect.scrollIntoViewIfNeeded();
 const defaultBounds=await modelSelect.boundingBox();assert.ok(defaultBounds.x>=0&&defaultBounds.x+defaultBounds.width<=390);
 await page.screenshot({path:join(dir,'default-model-mobile.png')});
 out.defaultModel={persisted:'gpt-6-astra',failedSaveRetained:true,cancelRestored:true,mobileFits:true};
 await page.setViewportSize({width:1440,height:1000});
 await page.screenshot({path:join(dir,'default-model-desktop.png')});
 await post('/api/settings/llm/save',{providerId:'local',id:'local',baseUrl:modelUrl,model:'fixture-original'});await post('/api/settings/llm/activate',{id:'local'});
 await go({activeView:'model'});const llm=page.locator('[data-llm-connections]');await llm.waitFor();out.connection={before:await llm.locator('[name=model]').inputValue()};
 await page.locator('.model-prompt-settings>summary').click();const legacy=page.locator('#model-config-form');await legacy.locator('[data-action=form-settings-edit]').click();
 await legacy.locator('[name=systemPrompt]').fill('只修改系统提示词');await legacy.locator('[data-action=form-settings-save]').click();await legacy.locator('[data-edit-status=saved]').waitFor();
 out.connection.afterSavedPrompt=(await bootstrap()).settings.config.model;out.connection.activeBefore='local';out.connection.activeAfterPrompt=(await bootstrap()).settings.config.llmConnections.activeId;assert.equal(out.connection.activeAfterPrompt,'local');
 // Recorded since the script was written, never compared (2026-11-14): saving only the system prompt must leave the model alone.
 assert.equal(out.connection.afterSavedPrompt,out.connection.before);
 // Change the same provider in another settings surface, then use the cached form.
 await post('/api/settings/model',{model:'fixture-updated'});
 await expandNavigation('system');
 await page.locator('.reading-sidebar [data-action=open-view][data-view=settings]').click();
 await page.locator('.local-settings').waitFor();
 // A navigation bootstrap refresh must be reflected when returning to model management.
 await expandNavigation('system');
 const modelEntry=page.locator('.reading-sidebar [data-action=open-view][data-view=model]');await modelEntry.click();await page.waitForTimeout(900);
 out.connection.apiModel=(await bootstrap()).settings.config.llmConnections.profiles.find(p=>p.id==='local').model;out.connection.displayedModel=await llm.locator('[name=model]').inputValue();assert.equal(out.connection.displayedModel,out.connection.apiModel);
 await llm.locator('[data-action=llm-edit]').click();await llm.locator('[name=model]').fill('fixture-third');await llm.locator('[data-action=llm-save]').click();await page.waitForTimeout(500);out.connection.saveStatus=await llm.locator('.settings-edit-toolbar').getAttribute('data-edit-status');out.connection.message=await llm.locator('.settings-edit-toolbar').innerText();
 assert.equal(out.connection.saveStatus,'saved');
 await llm.locator('[data-action=llm-edit]').click();await llm.locator('[name=model]').fill('unsaved-conflict');await post('/api/settings/model',{model:'changed-elsewhere'});await llm.locator('[data-action=llm-save]').click();await llm.locator('[data-action=llm-reload]').waitFor();assert.equal(await llm.locator('[name=model]').inputValue(),'unsaved-conflict');assert.equal(await llm.locator('[data-action=llm-save]').isDisabled(),true);await llm.locator('[data-action=llm-reload]').click();await llm.locator('[data-action=llm-edit]').waitFor();assert.equal(await llm.locator('[name=model]').inputValue(),'changed-elsewhere');
 await page.screenshot({path:join(dir,'connection-stale.png')});
 await go({activeView:'chat',selectedChatId:'fixture-chat'});
 out.historicalBefore=await page.locator('.message.assistant .message-role').innerText();await page.locator('[data-action=toggle-agent-selector]').click();await page.locator(`#agent-selector-panel [data-agent-id="${custom}"]`).click();await page.waitForTimeout(500);out.historicalAfter=await page.locator('.message.assistant .message-role').innerText();
 // Also recorded and never compared: an earlier reply keeps the role name it was written under when the chat's Agent changes.
 assert.equal(out.historicalAfter,out.historicalBefore);
 out.layout=[];
 for(const viewport of [{width:1440,height:1000},{width:900,height:660},{width:390,height:844},{width:320,height:740}]){
 await page.setViewportSize(viewport);await page.waitForTimeout(1000);
 const metrics=await page.evaluate(()=>{const btn=document.querySelector('[data-form=composer] button[type=submit]'),card=document.querySelector('.composer-card');const r=btn.getBoundingClientRect(),c=card.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;return {send:{x:r.x,y:r.y,width:r.width,height:r.height},card:{x:c.x,y:c.y,width:c.width,height:c.height,scrollWidth:card.scrollWidth},centerReceivesClick:btn.contains(document.elementFromPoint(x,y)),fitsScreen:r.right<=innerWidth&&r.bottom<=innerHeight};});out.layout.push({viewport,...metrics});assert.equal(metrics.fitsScreen,true,JSON.stringify({viewport,...metrics}));assert.equal(metrics.centerReceivesClick,true);await page.screenshot({path:join(dir,`chat-${viewport.width}.png`)});
 }
 await page.locator('#composer').fill(narrowPrompt);
 const sendDeadline = performance.now() + 30000;
 const timeLeft = () => {
   const ms = Math.ceil(sendDeadline - performance.now());
   assert.ok(ms > 0, 'Narrow-screen delivery exceeded its 30s deadline');
   return ms;
 };
 const [sent] = await Promise.all([
   page.waitForEvent('requestfinished', {
     predicate: request => new URL(request.url()).pathname === '/api/chat/send/stream' && request.method() === 'POST',
     timeout: timeLeft(),
   }),
   page.locator('[data-form=composer] button[type=submit]').click({ timeout: timeLeft() }),
 ]);
 assert.ok((await sent.response()).ok());
 assert.equal(sent.postDataJSON().content, narrowPrompt);
 const messages = (await bootstrap({ signal: AbortSignal.timeout(timeLeft()) })).activeChat.messages;
 assert.equal(messages.at(-2)?.content, narrowPrompt);
 const reply = messages.at(-1);
 assert.equal(reply.role, 'assistant');
 assert.equal(reply.content, narrowReply);
 assert.equal(reply.metadata.completion.outcome, 'completed');
 assert.deepEqual(modelCalls, ['answer', 'check']);
 await page.locator('.message.assistant[data-message-id="' + reply.id + '"]').getByText(narrowReply, { exact: true }).waitFor({ timeout: timeLeft() });
 out.narrowSend = { reply: reply.content, outcome: reply.metadata.completion.outcome, modelCalls };
 await page.setViewportSize({width:1440,height:1000});await go({activeView:'settings'});await page.locator('[data-tab=voice]').click();
 out.voice={openOptionsDisabled:await page.locator('[data-action=settings-voice-options]').isDisabled(),configLinkDisabled:await page.locator('[data-action=select-customize-item][data-id=openai-compatible]').isDisabled()};
 await page.screenshot({path:join(dir,'voice-readonly.png')});
 assert.deepEqual(out.voice,{openOptionsDisabled:false,configLinkDisabled:false});
 await page.locator('[data-action=select-customize-item][data-id=openai-compatible]').click();const audio=page.locator('#connector-config-form');await audio.waitFor();assert.equal(await audio.locator('[name=authMode],[name=baseUrl],[name=model],[name=systemPrompt]').count(),0);await audio.locator('[data-action=form-settings-edit]').click();await audio.locator('[name=whisperBaseUrl]').fill(base+'/whisper');await audio.locator('[data-action=form-settings-save]').click();await audio.locator('[data-edit-status=saved]').waitFor();assert.equal((await bootstrap()).settings.config.llmConnections.activeId,'local');assert.deepEqual(errors,[]);
 // Retired automatic selection is absent; old policies cannot re-enable it.
 await go({activeView:'model'});
 assert.equal(await page.locator('[data-smart-routing]').count(),0);
 // This home's config.json holds a policy with defaultMode 'smart' (written at the top): it is not served, and its settings API is gone.
 assert.equal('smartRouting' in (await bootstrap()).settings.config,false);
 const retiredRouting=await fetch(base+'/api/settings/smart-routing',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});assert.equal(retiredRouting.status,405);
 assert.equal(await page.locator('[data-extra-fast]').count(),0);
 const retired=await fetch(base+'/api/settings/extra-fast',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});assert.equal(retired.status,405);
 await go({activeView:'chat',selectedChatId:'fixture-chat'});
 await page.locator('[data-action=toggle-model-picker]').click();
 assert.equal(await page.locator('[data-action=pick-default-model][data-model-mode=smart]').count(),0);
 const fixed=page.locator('[data-action=pick-default-model][data-model]:not([data-model=""])').first();
 const fixedID=await fixed.getAttribute('data-model');await fixed.click();
 await page.waitForFunction(()=>!document.querySelector('[data-action=toggle-model-picker]')?.disabled);
 assert.equal((await bootstrap()).activeChat.modelSelection.model,fixedID);
 assert.notEqual((await bootstrap()).activeChat.modelSelection.mode,'smart');
 out.smartRouting={served:false,retiredRoutingAPI:retiredRouting.status,retiredAPI:retired.status,fixedPicker:true};
 assert.deepEqual(errors,[]);

 // Runtime flags are real saved configuration; environment overrides stay visible and locked.
 await go({activeView:'customize',selectedCustomizeSection:'advanced'});
 const behavior=page.locator('[data-behavior-settings]');await behavior.waitFor();
 assert.equal(await behavior.locator('[name=toolChainHistory]').isDisabled(),true);
 assert.equal(await page.locator('[data-action=refresh-advanced-status]').innerText(),'Refresh status');
 await behavior.locator('[data-action=behavior-settings-edit]').click();
 assert.equal(await behavior.locator('[name=browserControl]').isDisabled(),true);
 assert.match(await behavior.innerText(),/MELO_CDP_ENABLED/);
 await behavior.locator('[name=toolChainHistory]').check();
 await page.route('**/api/settings/model',route=>route.fulfill({status:500,contentType:'application/json',body:JSON.stringify({error:'fixture save failure'})}),{times:1});
 await behavior.locator('[data-action=behavior-settings-save]').click();
 await behavior.locator('[data-edit-status=error]').waitFor();
 assert.equal(await behavior.locator('[name=toolChainHistory]').isChecked(),true);
 await behavior.locator('[data-action=behavior-settings-save]').click();
 await behavior.locator('[data-edit-status=saved]').waitFor();
 assert.equal((await bootstrap()).settings.config.behavior.toolChainHistory,true);
 await go({activeView:'customize',selectedCustomizeSection:'advanced'});
 assert.equal(await behavior.locator('[name=toolChainHistory]').isChecked(),true);
 await behavior.locator('[data-action=behavior-settings-edit]').click();
 await behavior.locator('[name=toolChainHistory]').uncheck();
 await behavior.locator('[data-action=behavior-settings-cancel]').click();
 assert.equal(await behavior.locator('[name=toolChainHistory]').isChecked(),true);
 await behavior.scrollIntoViewIfNeeded();await page.screenshot({path:join(dir,'runtime-behavior.png')});
 out.runtimeBehavior={persisted:true,failedSaveRetained:true,cancelRestored:true,environmentLocked:true};
 // Real composer dialog: invalid values stay editable, cancel preserves text, valid links become drafts.
 await go({activeView:'chat',selectedChatId:'fixture-chat'});
 await page.locator('#composer').fill('preserved draft');
 const openLink=async()=>{await page.locator('[data-action=toggle-composer-attachment-menu]').click();await page.locator('[data-action=add-link-attachment]').click();};
 await openLink();const linkDialog=page.locator('dialog.input-dialog');await linkDialog.waitFor();
 await linkDialog.locator('input').fill('javascript:alert(1)');
 await linkDialog.locator('button[type=submit]').click();
 assert.equal(await linkDialog.locator('input').getAttribute('aria-invalid'),'true');
 await page.screenshot({path:join(dir,'link-validation.png')});
 await linkDialog.locator('button[type=button]').click();
 assert.equal(await page.locator('#composer').inputValue(),'preserved draft');
 await openLink();await linkDialog.locator('input').fill('https://example.com/audit');
 await linkDialog.locator('button[type=submit]').click();await linkDialog.waitFor({state:'detached'});
 assert.equal(await page.locator('#composer').inputValue(),'preserved draft');
 assert.ok(await page.locator('.composer-card').innerText().then(text=>text.includes('example.com')));
 const colors=await page.evaluate(()=>{const e=document.querySelector('.composer-card'),c=getComputedStyle(e);return {background:c.backgroundColor,color:c.color,fontSize:c.fontSize};});
 assert.notEqual(colors.color,'rgba(0, 0, 0, 0)');assert.ok(parseFloat(colors.fontSize)>0);
 await page.screenshot({path:join(dir,'audit-composer.png')});
 out.linkDialog={cancelKeepsDraft:true,invalidKeptOpen:true,validAttached:true,colors};
 await go({activeView:'settings'});
 await page.locator('.local-settings header [data-view=model]').click();
 const editor=page.locator('[data-llm-connections]');
 await editor.locator('[data-rail-method=codex]').click();
 assert.equal(await editor.locator('[name=apiKey],[name=baseUrl]').count(),0);
 await editor.locator('.llm-auth-card').waitFor();
 await page.screenshot({path:join(dir,'connection-login.png')});
 const keyIDs=[];
 for (let n=1;n<=5;n++) {
   if(n===1) await editor.locator('[data-rail-method=api-key]').click();
   else await editor.locator('[data-action=llm-new]').click();
   await editor.locator('[data-action=llm-new-provider]').selectOption('custom');
   await editor.locator('[name=name]').fill('Account '+n);
   await editor.locator('[name=baseUrl]').fill('https://example.invalid/v1');
   if (n !== 1) await editor.locator('[name=model]').fill('shared-model');
   await editor.locator('[name=apiKey]').fill('fixture-key-'+n);
   await editor.locator('[data-action=llm-save]').click();
   await editor.locator('[data-action=llm-select]').waitFor();
   keyIDs.push(await editor.locator('[data-action=llm-select]').inputValue());
   const button=editor.locator('[data-action=llm-activate]');
   if (n === 1) {
     await editor.locator('[data-saved-key]').waitFor();
     assert.equal(await button.isDisabled(),true);
     await page.reload();
     await editor.locator('[data-saved-key]').waitFor();
     assert.equal(await editor.locator('[name=name]').inputValue(),'Account 1');
     await editor.locator('[data-action=llm-edit]').click();
     assert.equal(await editor.locator('[name=apiKey]').inputValue(),'');
     await editor.locator('[name=model]').fill('shared-model');
     await editor.locator('[data-action=llm-save]').click();
     await page.waitForFunction(()=>document.querySelector('[data-action=llm-activate]')?.disabled === false);
   }
 }
 assert.equal(new Set(keyIDs).size,5);
 for(const id of [keyIDs[4],keyIDs[1]]) {
   await editor.locator('[data-action=llm-select]').selectOption(id);
   await editor.locator('[data-action=llm-activate]').click();
   await editor.locator('[data-action=llm-activate][aria-pressed=true]').waitFor();
   assert.equal((await bootstrap()).settings.config.llmConnections.activeId,id);
 }
 await editor.locator('[data-rail-method=api-key][aria-pressed=true]').scrollIntoViewIfNeeded();
 await page.screenshot({path:join(dir,'five-key-connections.png')});
 await page.setViewportSize({width:390,height:844});
 await editor.locator('[data-action=llm-method]').scrollIntoViewIfNeeded();
 const connectionOverflow=await editor.locator('input,select,button').evaluateAll(elements=>elements.filter(el=>{
   const r=el.getBoundingClientRect();return r.width>0 && (r.left<0 || r.right>window.innerWidth);
 }).map(el=>el.getAttribute('name') || el.getAttribute('data-action')));
 assert.deepEqual(connectionOverflow,[],'the connection form must fit a narrow viewport');
 await page.screenshot({path:join(dir,'connection-api-mobile.png')});
 await page.setViewportSize({width:1440,height:1000});
 await go({activeView:'chat',selectedChatId:'fixture-chat'});
 await page.locator('[data-action=toggle-model-picker]').click();
 await page.locator(`[data-action=pick-default-model][data-profile-id="${keyIDs[2]}"][data-model="shared-model"]`).click();
 await page.waitForFunction(()=>document.querySelector('[data-action=toggle-model-picker]')?.innerText.includes('Account 3'));
 const confirmed=await bootstrap();
 assert.equal(confirmed.activeChat.modelSelection.profileId,keyIDs[2]);
 assert.equal(confirmed.settings.config.llmConnections.activeId,keyIDs[1]);
 out.sameProviderKeys={saved:5,global:'Account 2',conversation:'Account 3'};
 assert.deepEqual(errors,[]);
 out.errors=errors;await writeFile(join(dir,'findings.json'),JSON.stringify(out,null,2));console.log(JSON.stringify(out,null,2));
}catch(e){console.error(e.stack);if(browser){const pages=browser.contexts().flatMap(c=>c.pages());await pages[0]?.screenshot({path:join(dir,'failure.png')});}process.exitCode=1;}
finally{await browser?.close();child.kill('SIGTERM');await closed;await new Promise(resolve=>model.close(resolve));await writeFile(join(dir,'server.log'),logs);}
