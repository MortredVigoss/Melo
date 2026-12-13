import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {launchTestChrome} from '../src/testSupport/testChrome.js';
import {createServer} from 'node:http';

// While a reply runs: the steps show in the chat, Agent/model stay changeable, and
// text typed into the composer is a supplement. A supplement arriving while a
// response is in flight invalidates that proposal and stays in the same turn.
test('a running reply shows its steps, keeps controls usable and takes a supplement', {timeout:120000}, async t=>{
 const home=await mkdtemp(join(tmpdir(),'melo-live-run-'));let browser;
 const proof='.tmp/live-run-20261017/screenshots';await mkdir(proof,{recursive:true});
 const requests=[];
 const sleep=ms=>new Promise(r=>setTimeout(r,ms));
 let releaseReply,releaseTool,heldReply=false;
 const toolStarted=Promise.withResolvers();
 const replyGate=new Promise(resolve=>{releaseReply=resolve;}),toolGate=new Promise(resolve=>{releaseTool=resolve;});
 // Hold the actual model response until the browser submits its supplement.
 // A slow CI browser must not race against a fixed streaming duration.
 const model=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=raw?JSON.parse(raw):{};
  const outputs=(body.input||[]).filter(item=>item.type==='function_call_output');
  requests.push({path:req.url,body:JSON.stringify(body),toolResults:outputs.length,outputs});
  const historyArguments=query=>{
   const definition=(body.tools||[]).find(tool=>tool.name==='search_history');
   assert.ok(definition,'the fixture may only request a currently offered history tool');
   return Object.fromEntries(Object.keys(definition.parameters.properties).map(key=>[key,key==='query'?query:null]));
  };
  res.setHeader('content-type','text/event-stream');
  const pieces=['床前','明月','光，','疑是','地上','霜。'];
  if(raw.includes("You are Melo's task completion checker")){
   assert.equal(body.tools,undefined,'delivery checks cannot execute tools');
   const report=JSON.stringify({decision:'partial',reasonType:'unavailable',reason:'This fixture does not verify a complete historical poem.',nextStep:'',requirements:[{text:'找出以前的五言诗',kind:'external_fact',status:'unavailable',evidenceIds:[]}]});
   res.end(`data: ${JSON.stringify({type:'response.completed',response:{id:'fixture-check',model:'fixture-model',status:'completed',output:[{type:'message',role:'assistant',id:'check',status:'completed',content:[{type:'output_text',text:report,annotations:[]}]}]}})}\n\n`);
  } else if(req.url.endsWith('/responses')&&raw.includes('查一下以前的诗')&&raw.includes('search_history')&&!(body.input||[]).some(item=>item.type==='function_call_output')){
   // Hold a proposed call while the browser submits a supplement. The host must
   // reject this superseded proposal before the actual history tool executes.
   toolStarted.resolve();
   await toolGate;
   res.end(`data: ${JSON.stringify({type:'response.completed',response:{id:'fixture-tool',model:'fixture-model',status:'completed',output:[{type:'function_call',id:'item-poems',call_id:'call_poems',name:'search_history',arguments:JSON.stringify(historyArguments('诗')),status:'completed'}]}})}\n\n`);
  } else if(req.url.endsWith('/responses')&&raw.includes('查一下以前的诗')&&outputs.some(item=>item.call_id==='call_poems'&&item.output.includes('REQUEST_CHANGED'))&&!outputs.some(item=>item.call_id==='call_poems_replanned')){
   res.end(`data: ${JSON.stringify({type:'response.completed',response:{id:'fixture-replanned',model:'fixture-model',status:'completed',output:[{type:'function_call',id:'item-poems-replanned',call_id:'call_poems_replanned',name:'search_history',arguments:JSON.stringify(historyArguments('五言诗')),status:'completed'}]}})}\n\n`);
  } else if(req.url.endsWith('/responses')){
   for(const delta of pieces){res.write(`data: ${JSON.stringify({type:'response.output_text.delta',delta})}\n\n`);if(!heldReply){heldReply=true;await replyGate;}}
   res.end(`data: ${JSON.stringify({type:'response.completed',response:{id:'fixture',model:'fixture-model',status:'completed',output:[{type:'message',role:'assistant',id:'m',status:'completed',content:[{type:'output_text',text:pieces.join(''),annotations:[]}]}]}})}\n\n`);
  } else {
   for(const content of pieces){res.write(`data: ${JSON.stringify({choices:[{index:0,delta:{content}}]})}\n\n`);if(!heldReply){heldReply=true;await replyGate;}}
   res.end('data: [DONE]\n\n');
  }
 });model.listen(0,'127.0.0.1');await once(model,'listening');
 // The Responses protocol carries native tool calls (chat completions would use the text tool loop).
 await writeFile(join(home,'config.json'),JSON.stringify({authMode:'api-key',apiProtocol:'responses',apiKey:'fixture-key',model:'fixture-model',baseUrl:`http://127.0.0.1:${model.address().port}/v1`,conversationModelSelected:true}));
 const child=spawn(process.execPath,['src/server.js','--host','127.0.0.1','--port','0'],{env:{...process.env,MELO_HOME:home,MELO_TEST_MODE:'1',MELO_MEMORY_RUNTIME:'0',MELO_DREAMING_ENABLED:'0',
  MELO_AUTH_MODE:'api-key',MELO_BASE_URL:`http://127.0.0.1:${model.address().port}/v1`,MELO_API_KEY:'fixture-key',MELO_MODEL:'fixture-model'},stdio:['ignore','pipe','pipe']});
 const closed=once(child,'exit');
 // The server is stopped (and awaited) even when closing the browser fails, so a failed run never orphans it.
 t.after(async()=>{releaseReply();releaseTool();try{await browser?.close();}finally{model.closeAllConnections();model.close();const kill=setTimeout(()=>child.kill('SIGKILL'),5000);child.kill('SIGTERM');await closed;clearTimeout(kill);await rm(home,{recursive:true,force:true,maxRetries:5});}});
 const base=await new Promise((resolve,reject)=>{let log='';const timer=setTimeout(()=>reject(Error('Startup timeout '+log)),15000);child.stdout.on('data',chunk=>{log+=chunk;const m=log.match(/listening at (http:\/\/[^\s]+)/i)||log.match(/(http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1].replace(/\/$/,''));}});child.stderr.on('data',chunk=>{log+=chunk;});});
 const post=async(path,body)=>{const r=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.equal(r.status,200,path);return r.json();};
 const chatId=(await post('/api/chats',{projectId:null,mode:'chat'})).activeChat.id;
 await post('/api/settings',{activeMode:'chat',activeView:'chat',selectedChatId:chatId});
 browser=await launchTestChrome(chromium);
 const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
 // This fixture asserts Chinese labels; set the preference explicitly, independent of the host locale.
    assert.equal((await fetch(base + '/api/settings/local', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({preferences:{interfaceLanguage:'zh-CN'}})})).status,200);
    await page.goto(base);
 const composer=page.locator('#composer');await composer.waitFor();
 await composer.fill('不要使用工具，写一首关于月亮的诗');await page.locator('[data-form=composer] button[type=submit]').click();
 // Mid-reply: the stop button is there, steps render in the chat, and the controls are not locked.
 await page.locator('[data-action=stop-send]').waitFor();
 assert.equal(await page.locator('[data-action=stop-send]').evaluate(el=>!!el.closest('[inert]')),false,'click-to-send keeps stop interactive');
 await page.locator('.run-steps .run-step').first().waitFor({timeout:10000});
 const record=page.locator('.live-record');
 assert.equal(await record.getAttribute('open'),null);
 await record.locator(':scope > summary').first().click();
 await record.locator('.activity-steps .run-step').first().waitFor();
 assert.ok(await record.locator('.activity-body').isVisible());
 const layout=await record.evaluate(el=>{
  const outer=getComputedStyle(el),body=getComputedStyle(el.querySelector('.activity-body'));
  return [outer.backgroundColor,outer.backgroundImage,outer.boxShadow,outer.borderTopWidth,
    body.borderInlineStartWidth,parseFloat(body.paddingInlineStart)];
 });
 assert.deepEqual(layout.slice(0,5),['rgba(0, 0, 0, 0)','none','none','0px','1px']);
 assert.ok(layout[5]>=10,'expanded steps are indented beside a single vertical guide');
 await record.locator(':scope > summary').first().click();
 assert.ok(await page.locator('.run-steps').isVisible()&&await page.locator('.run-steps').evaluate(el=>{const r=el.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight;}),'steps are in view');
 assert.equal(await page.locator('[data-action=toggle-agent-selector]').isDisabled(),false,'Agent selector stays usable');
 assert.equal(await page.locator('[data-action=toggle-voice-input]').isDisabled(),false,'voice input stays usable');
 assert.match(await composer.getAttribute('placeholder'),/补充/);
 await page.screenshot({path:join(proof,'live-steps.png')});
 const mainRequests=()=>requests.filter(r=>r.body.includes('写一首关于月亮的诗')||r.body.includes('改成五言'));
 const before=mainRequests().length;
 await composer.fill('改成五言');await composer.press('Enter');
 await page.locator('.run-steps-note').filter({hasText:'改成五言'}).waitFor({timeout:5000});
 await page.locator('.run-steps-note').scrollIntoViewIfNeeded();
 assert.equal(await composer.inputValue(),'','the composer is cleared after a supplement');
 releaseReply();
 await page.screenshot({path:join(proof,'supplement-sent.png')});
 // Even a plain draft must incorporate the amendment before it is delivered.
 const boot=async()=>(await fetch(base+'/api/bootstrap')).json();
 let chat;for(let i=0;i<200;i++){chat=(await boot()).activeChat;assert.equal(chat?.id,chatId);if((chat?.messages||[]).length>=2)break;await sleep(100);}
 assert.deepEqual(chat.messages.map(m=>m.role),['user','assistant'],'the amended draft is delivered in its original turn');
 assert.equal(chat.messages[0].content,'不要使用工具，写一首关于月亮的诗\n\n补充：改成五言');
 assert.equal(chat.messages[1].content,'床前明月光，疑是地上霜。');
 assert.ok(mainRequests().length>before,'the supplement reached the model');
 assert.ok(mainRequests().at(-1).body.includes('改成五言'));
 await page.locator('[data-action=stop-send]').waitFor({state:'detached',timeout:15000});
 // During a proposed tool step the supplement also stays in the same turn. A
 // new proposal must run before the model receives a real history result.
 await composer.fill('查一下以前的诗');await composer.press('Enter');
 await page.locator('[data-action=stop-send]').waitFor();
 // The stop button is optimistic. This scenario specifically amends an
 // in-flight proposal, not the separately tested pre-dispatch queue.
 await toolStarted.promise;
 await composer.fill('只要五言');await composer.press('Enter');
 await page.locator('.run-steps-note').filter({hasText:'只要五言'}).waitFor({timeout:5000});
 releaseTool();
 for(let i=0;i<200;i++){chat=(await boot()).activeChat;if((chat?.messages||[]).length>=4)break;await sleep(100);}
 assert.deepEqual(chat.messages.map(m=>m.role),['user','assistant','user','assistant'],'used in the same turn, not sent as another message');
 assert.equal(chat.messages[2].content,'查一下以前的诗\n\n补充：只要五言');
 const turn=requests.filter(r=>r.body.includes('查一下以前的诗'));
 assert.equal(turn.length,4,'superseded proposal, replan, actual tool result and tool-free delivery check');
 assert.equal(turn[0].body.includes('只要五言'),false);assert.equal(turn[0].toolResults,0);
 assert.ok(turn[1].body.includes('只要五言')&&turn[1].toolResults===1,'the replan carries the superseded proposal receipt and supplement');
 const superseded=JSON.parse(turn[1].outputs[0].output);
 assert.equal(superseded.ok,false);assert.match(turn[1].outputs[0].output,/REQUEST_CHANGED/);
 const executedRecords=chat.messages[3].toolResults||[];
 assert.equal(executedRecords.some(row=>row.toolCallId==='call_poems'),false,'the obsolete proposal has no actual tool execution');
 assert.equal(turn[2].toolResults,2);
 const executed=turn[2].outputs.find(item=>item.call_id==='call_poems_replanned');
 assert.ok(executed,'the new proposal has a real tool receipt');
 assert.equal(JSON.parse(executed.output).ok,true,'the requested history lookup actually runs: '+executed.output);
 assert.equal(executedRecords.filter(row=>row.toolCallId==='call_poems_replanned'&&row.ok).length,1,'only the new lookup is recorded as executed');
 assert.ok(turn[3].body.includes("You are Melo's task completion checker")&&turn[3].body.includes('只要五言'),'the delivery check retains the supplement');
 assert.equal(JSON.parse(turn[3].body).tools,undefined);
 await page.locator('[data-action=stop-send]').waitFor({state:'detached',timeout:15000});
 assert.deepEqual(errors,[]);
});
