import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { createRequestContext } from '../../runtime/requestContext.js';
import { runWithRequestContext } from '../../runtime/requestScope.js';
import { sendChatMessage } from './sendChatMessage.js';
import { scheduleChatTurn } from './turnScheduler.js';
import { drainPostTurnTasks } from '../../runtime/postTurnTasks.js';
import { loadState } from '../../state/stateStore.js';
import { readExecutionScene, saveExecutionScene, selectSceneImage } from './executionScenes.js';
import { imageFollowUpAttachments, restoreImageRetry } from './imageTurnState.js';

const png = color => sharp({create:{width:512,height:512,channels:4,background:color}}).png().toBuffer();
const red = await png('#ff0000'), blue = await png('#0000ff');
const dataUrl = bytes => `data:image/png;base64,${bytes.toString('base64')}`;
async function fixture(t, respond = () => ({bytes:blue}), extraEnv = {}) {
  const home = await mkdtemp(join(tmpdir(),'melo-image-turn-'));
  // A project directory is separate from the private Melo store.
  const workspace = await mkdtemp(join(tmpdir(),'melo-image-project-'));
  t.after(() => rm(workspace,{recursive:true,force:true}));
  await mkdir(join(home,'desktop'),{recursive:true});
  const requests = [];
  const server = createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req) chunks.push(chunk);
    const raw=Buffer.concat(chunks), type=req.headers['content-type'];
    let input;
    if(type?.startsWith('multipart/')) {
      const form=await new Response(raw,{headers:{'content-type':type}}).formData();
      input={prompt:form.get('prompt'),images:await Promise.all(form.getAll('image[]').map(async file=>Buffer.from(await file.arrayBuffer())))};
    } else input=JSON.parse(raw.toString());
    requests.push({url:req.url,...input});
    const result=await respond(requests.length,input);
    if(res.destroyed)return;
    res.setHeader('content-type','application/json');
    res.statusCode=result.status || 200;
    res.end(JSON.stringify(result.status ? {error:'fixture failure'} : {model:'fixture-image',data:[{b64_json:result.bytes.toString('base64')}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{await drainPostTurnTasks(home);server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await removeTraceFixtureHome(home);});
  const baseUrl=`http://127.0.0.1:${server.address().port}/v1`;
  await writeFile(join(home,'config.json'),JSON.stringify({authMode:'local',model:'fixture-vision',baseUrl,apiKey:'fixture',
    imageSettings:{engine:'openai-api',profileId:'fixture',model:'fixture-image'},
    llmProfiles:{fixture:{id:'fixture',name:'Fixture',authMode:'api-key',apiProtocol:'chat-completions',baseUrl,apiKey:'fixture',model:'fixture-image'}},
  }));
  await writeFile(join(home,'desktop/state.json'),JSON.stringify({chats:[{id:'chat',title:'Audit',projectId:'project',messages:[]}],projects:[{id:'project',title:'Audit',workspacePath:workspace}]}));
  const env={MELO_TEST_MODE:'1',MELO_DREAMING_ENABLED:'0',MELO_MOCK_RESPONSE:'fixture reply',MELO_AUTH_MODE:'local',MELO_BASE_URL:baseUrl,OPENAI_BASE_URL:baseUrl,MELO_API_KEY:'fixture',OPENAI_API_KEY:'fixture',MELO_MODEL:'fixture-vision',...extraEnv};
  const context=(requestId,signal)=>createRequestContext({home,chatId:'chat',requestId,signal,env});
  const scope=context('read');
  const state=()=>runWithRequestContext(scope,()=>loadState({home}));
  const scene=runId=>runWithRequestContext(scope,()=>readExecutionScene(home,runId));
  const send=(requestId,options={})=>sendChatMessage({chatId:'chat',requestId,content:'生成一张海报',imageTask:{action:'generate'},skipBootstrap:true,...options,context:context(requestId,options.signal)});
  return {home,workspace,requests,context,scope,state,scene,send};
}

test('follow-up edit uses the last generated result, including text-only generation', async t=>{
  const f=await fixture(t);
  await f.send('first',{content:'把图片换背景',imageTask:{action:'edit'},attachments:[{id:'original',kind:'image',url:dataUrl(red)}]});
  await f.send('second',{content:'改成白色背景',imageTask:{action:'edit'}});
  assert.equal(f.requests.length,2);
  assert.ok(f.requests[1].images[0].equals(blue),'second edit must use the generated blue image, not red upload');
  await f.send('third');
  assert.equal(f.requests[2].url,'/v1/images/generations','new generation must not inherit an old reference');
  await f.send('fourth',{content:'换背景',imageTask:{action:'edit'}});
  assert.equal(f.requests.length,4,'a text-only generation must also be editable');
  assert.ok(f.requests[3].images[0].equals(blue));
});

test('selected candidate is the editing source; expired presentation URLs are not the identity', async t=>{
  const f=await fixture(t,n=>({bytes:n===1?red:blue}));
  const first=await f.send('first',{imageTask:{action:'generate',count:1}});
  const scene=await f.scene(first.runId);
  const path=join(f.workspace,'generated','candidate.png');await writeFile(path,blue);
  scene.artifacts.push({...scene.artifacts[0],id:'candidate',path,url:'http://127.0.0.1/expired.png'});
  selectSceneImage(scene,'candidate');
  await runWithRequestContext(f.scope,()=>saveExecutionScene(f.home,scene));
  await f.send('second',{content:'换背景',imageTask:{action:'edit'}});
  assert.ok(f.requests[1].images[0].equals(blue));
});

test('new upload wins; an unrelated turn does not inherit generated images', async t=>{
  const f=await fixture(t);
  await f.send('first');
  await f.send('second',{content:'把这张图片换背景',imageTask:{action:'edit'},attachments:[{id:'new',kind:'image',url:dataUrl(red)}]});
  assert.ok(f.requests[1].images[0].equals(red));
  await f.send('third',{content:'你好',imageTask:null});
  const state=await f.state();
  assert.equal(state.chats[0].messages.find(m=>m.role==='user'&&m.content==='你好').attachments.length,0);
});

test('cancelling inspection keeps the delivered image and cancellation state in chat', async t=>{
  const f=await fixture(t), controller=new AbortController();
  let finish;
  const finished=new Promise(resolve=>{finish=resolve;});
  let snapshotAtDelivery;
  await assert.rejects(f.send('cancel',{imageTask:{action:'generate',count:2,inspect:true},signal:controller.signal,
    onDelta:async()=>{snapshotAtDelivery=await f.state();},
    sseEmitter:(kind,event)=>{
      if(kind==='execution_event'&&event.messageId==='stage.imageCheck'&&event.status==='running')controller.abort();
      if(kind==='execution_scene'&&event.scene.status==='cancelled')finish(event.scene);
    },
  }),{name:'AbortError'});
  const scene=await finished;
  const stored=await f.state();
  const assistant=stored.chats[0].messages.filter(m=>m.role==='assistant');
  assert.equal(snapshotAtDelivery.chats[0].messages.filter(m=>m.role==='assistant').length,1,'save before display');
  assert.equal(assistant.length,1);
  assert.match(assistant[0].content,/1\/2/);
  assert.match(assistant[0].content,/取消|停止/);
  assert.equal(scene.messageId,assistant[0].id);
  assert.equal(assistant[0].metadata.completion?.outcome,'cancelled');
  assert.equal(assistant[0].metadata.completion?.completedSteps,1);
  assert.equal(stored.chatRuns.find(r=>r.requestId==='cancel').status,'cancelled');
  assert.equal(f.requests.length,1);
  await assert.rejects(f.send('cancel',{imageTask:{action:'generate',count:2,inspect:true}}),{code:'REQUEST_INTERRUPTED'});
  assert.equal(f.requests.length,1,'retry of same request cannot regenerate');
});

test('missing-image retry restores the full original text and the task, ignoring the shortened UI summary', async t=>{
  // A provider rejection is known; a 5xx response is checked separately as uncertain.
  const f=await fixture(t,n=>n===2?{status:400}:{bytes:blue});
  const content='生成两张海报。'+'保持柔和光线和清晰布局。'.repeat(370)+'最终必须写出 TAIL-KEEP。';
  const first=await f.send('first',{content});
  const scene=await f.scene(first.runId);
  assert.ok(scene.query.length<content.length);
  await f.send('retry',{content:scene.query,imageTask:{action:'generate',count:1,retryOf:first.runId}});
  assert.equal(f.requests.length,3);
  assert.match(f.requests[2].prompt,/TAIL-KEEP/);
  const state=await f.state();
  assert.equal(state.chats[0].messages.filter(m=>m.role==='user').at(-1).content,content);
  assert.equal(state.chats[0].messages[0].metadata.imageTask.count,2);
});

test('a missing selected artifact fails clearly instead of editing the old upload', async t=>{
  const f=await fixture(t);
  const first=await f.send('first',{content:'把图片换背景',imageTask:{action:'edit'},attachments:[{id:'original',kind:'image',url:dataUrl(red)}]});
  const scene=await f.scene(first.runId);
  await rm(scene.artifacts[0].path);
  await assert.rejects(f.send('second',{content:'换背景',imageTask:{action:'edit'}}),/不会退回更早的原图/);
  assert.equal(f.requests.length,1);
});

test('an artifact in another chat cannot be inherited through a forged run reference', async t=>{
  const f=await fixture(t);
  const first=await f.send('first');
  const state=await f.state();
  const assistant=state.chats[0].messages.find(m=>m.role==='assistant');
  const attachments=await runWithRequestContext(f.scope,()=>imageFollowUpAttachments({chat:{id:'other',messages:[assistant]},home:f.home,content:'换背景',attachments:[],imageTask:{action:'edit'}}));
  assert.deepEqual(attachments,[]);
  assert.ok(first.runId);
});

test('retry preserves source references, mask and inspection instead of caller overrides', ()=>{
  const original={action:'edit',count:3,inspect:true,mask:'original-mask',references:[{attachmentId:'source',role:'subject'}]};
  const attachment={id:'source',kind:'image',url:dataUrl(red)};
  const result=restoreImageRetry({messages:[{role:'user',content:'完整原请求',attachments:[attachment],metadata:{runId:'first',imageTask:original,imageJobs:[{status:'saved'},{status:'rejected'},{status:'saved'}]}}]},
    {action:'generate',count:1,retryOf:'first',inspect:false,references:[]});
  assert.equal(result.content,'完整原请求');
  assert.deepEqual(result.attachments,[attachment]);
  assert.deepEqual(result.imageTask,{...original,count:1,retryOf:'first'});
});

test('stopping between images without inspection saves one reply without retrying remaining outputs', async t=>{
  const f=await fixture(t), controller=new AbortController();
  let finish;const finished=new Promise(resolve=>{finish=resolve;});
  await assert.rejects(f.send('stop',{imageTask:{action:'generate',count:3},signal:controller.signal,
    onDelta:()=>controller.abort(),
    sseEmitter:(kind,event)=>{if(kind==='execution_scene'&&event.scene.status==='cancelled')finish();},
  }),{name:'AbortError'});
  await finished;
  const state=await f.state();
  const replies=state.chats[0].messages.filter(m=>m.role==='assistant');
  assert.equal(replies.length,1);assert.match(replies[0].content,/1\/3/);
  assert.equal(f.requests.length,1);
});

for (const [generated,expected] of [[0,'failed'],[1,'partial'],[2,'completed']]) {
  test('persisted image receipt and same-request replay reflect '+generated+' of 2 saved outputs',async t=>{
    const f=await fixture(t,n=>n<=generated?{bytes:blue}:{status:400});
    const options={content:'生成两张海报',imageTask:{action:'generate',count:2}};
    const result=await f.send('count',options);
    assert.equal(result.outcome,expected);
    assert.equal(result.messageSaved,true);
    const saved=(await f.state()).chats[0].messages.find(row=>row.id===result.assistantMessage.id);
    assert.equal(saved.metadata.completion.completedSteps,generated);
    if(generated) assert.equal(saved.metadata.imageDelivery.status,expected);
    const replay=await f.send('count',options);
    assert.equal(replay.outcome,expected);
    assert.equal(replay.replayed,true);
    assert.equal(f.requests.length,2,'replay must not dispatch again');
  });
}

test('revocation while generating stops the next image and preserves the first receipt on replay',async t=>{
  const {beginSupplements,addSupplement,endSupplements,readSupplements}=await import('./supplements.js');
  const {limitsReader}=await import('../../testSupport/messageReading.js');
  let revoked;
  const f=await fixture(t,n=>{
    if(n===1) revoked=addSupplement('chat','不要再使用工具',{home:f.home,requestId:'revoke',supplementId:'stop'});
    return {bytes:blue};
  });
  const options={content:'生成两张海报',imageTask:{action:'generate',count:2}};
  const run=beginSupplements('chat',f.context('revoke'),options.content);
  readSupplements('chat',f.context('revoke'),limitsReader({'不要再使用工具':['noTools']}));
  t.after(()=>endSupplements('chat',run));
  const result=await f.send('revoke',options);
  assert.ok(revoked);
  assert.equal(f.requests.length,1);
  assert.equal(result.outcome,'partial');
  const saved=(await f.state()).chats[0].messages.find(row=>row.id===result.assistantMessage.id);
  assert.equal(saved.metadata.completion.completedSteps,1);
  assert.equal(saved.metadata.completion.evidenceIds.length,1);
  assert.equal(saved.metadata.completion.reason,'IMAGE_PERMISSION_REVOKED');
  assert.equal((await f.send('revoke',options)).outcome,'partial');
  assert.equal(f.requests.length,1);
});

test('a picture the reading proved still asks first when what the user added could not be read', async t => {
  const { resolvePermission } = await import('../../tools/permissions.js');
  const { runtimeMessage } = await import('../../../shared/agent/runtimeMessages.js');
  const { beginSupplements, addSupplement, endSupplements, readSupplements } = await import('./supplements.js');
  const { clearInterpretationCache } = await import('./interpretation/turnInterpretation.js');
  const content = '生成一张海报', reading = JSON.stringify({ taskType: 'creative', risk: 'normal', restrictions: [], needsCurrentData: false, continuesPrevious: false, replyLanguage: 'zh-CN', refersToPreviousAttachment: false, linksToRead: [],
    requestedEffects: [{ kind: 'generate_media', medium: 'image', revises: false, target: content, confidence: 0.95 }] });
  const f = await fixture(t, undefined, { MELO_INTERPRETATION: 'restrictions=model,authorization=model', MELO_MOCK_RESPONSE: reading });
  for (const [id, answer, requests] of [['refused', false, 0], ['agreed', true, 1]]) {
    clearInterpretationCache();
    const run = beginSupplements('chat', f.context(id), content), cards = [];
    readSupplements('chat', f.context(id), async () => ({ modes: { restrictions: 'model' }, ok: false, reason: 'TIMEOUT' }));
    addSupplement('chat', '还有一件事', { home: f.home, requestId: id, supplementId: 'added' });
    const result = await f.send(id, { content, imageTask: undefined, sseEmitter: (type, event) => {
      if (type !== 'tool_permission') return;
      cards.push(event.confirm); assert.equal(f.requests.length, 0, 'nothing is sent while the question is open');
      runWithRequestContext(f.context('answer'), () => resolvePermission(event.requestId, answer, 'task'));
    } });
    endSupplements('chat', run);
    assert.deepEqual([cards, f.requests.length], [[['network']], requests], id);
    if (!answer) assert.equal(result.assistantMessage.content, runtimeMessage('networkUnconfirmed', 'zh-CN'));
  }
});

test('a message nobody has read starts no picture by its words: the model decides, and only a choice on screen is taken at once', async t => {
  // The fixture answers the interpretation with plain text, so no reading ever arrives.
  const f = await fixture(t, undefined, { MELO_INTERPRETATION: 'restrictions=model,authorization=model' });
  const events = [];
  for (const [id, imageTask] of [['words', undefined], ['auto', { action: 'auto' }]]) await f.send(id, { content: '生成一张海报', imageTask, sseEmitter: (type, event) => { if (['tool_permission', 'image_task_resolved'].includes(type)) events.push([type, event.action]); } });
  assert.deepEqual([f.requests.length, events[0]], [0, ['image_task_resolved', 'none']]);
  assert.ok(!events.some(([type]) => type === 'tool_permission'));
  await f.send('chosen'); assert.equal(f.requests.length, 1);
});

test('a limit on producing pictures turns the image task into looking at the picture', async t => {
  const text = '生成一张海报', reading = JSON.stringify({ taskType: 'factual', risk: 'normal', restrictions: [{ limit: 'generate_media', quote: text, standing: false }], requestedEffects: [], needsCurrentData: false, continuesPrevious: false, replyLanguage: 'zh', refersToPreviousAttachment: false, linksToRead: [] });
  const f = await fixture(t, undefined, { MELO_INTERPRETATION: 'restrictions=model', MELO_MOCK_RESPONSE: reading });
  const { userMessage } = await f.send('limited', { content: text, imageTask: { action: 'generate' }, imageAttachments: [], attachments: [{ id: 'a', kind: 'image', name: 'a.png', mimeType: 'image/png', url: dataUrl(red) }] });
  assert.equal(f.requests.length, 0);
  const saved = (await f.state()).chats[0].messages.find(row => row.role === 'user');
  assert.equal(saved.metadata.imageTask.action, 'analyze', JSON.stringify(userMessage?.metadata));
});

test('only a proven request for a picture runs the picture service without asking the model', async t => {
  const text = 'bitte so ein Plakat malen', other = 'erzähl mir etwas darüber', full = { taskType: 'creative', risk: 'normal', restrictions: [], needsCurrentData: false, continuesPrevious: false, replyLanguage: 'de', refersToPreviousAttachment: false, linksToRead: [] };
  const effect = (confidence, medium = 'image') => [{ kind: 'generate_media', medium, revises: false, target: text, confidence }];
  const { clearInterpretationCache } = await import('./interpretation/turnInterpretation.js');
  const run = async (content, requestedEffects) => {
    clearInterpretationCache();
    const f = await fixture(t, undefined, { MELO_INTERPRETATION: 'authorization=model', MELO_MOCK_RESPONSE: JSON.stringify({ ...full, requestedEffects }) });
    await f.send('turn', { content, imageTask: undefined });
    return f.requests.length;
  };
  assert.equal(await run(text, effect(0.95)), 1, 'words no rule knows');
  assert.equal(await run(text, effect(0.4)), 0, 'an unsure reading pays for nothing');
  assert.equal(await run(text, effect(0.95, 'video')), 0);
  assert.equal(await run('生成一张海报', []), 0, 'the rules alone no longer pay');
  assert.equal(await run(other, effect(0.95)), 0, 'the words were not said');
});

test('an earlier picture is changed when the interpretation says that the message is about it', async t => {
  const { clearInterpretationCache } = await import('./interpretation/turnInterpretation.js');
  const text = 'mach es bitte heller', env = { MELO_INTERPRETATION: 'authorization=model,continuation=model' };
  const answer = refersToPreviousAttachment => JSON.stringify({ taskType: 'creative', risk: 'normal', restrictions: [], needsCurrentData: false, continuesPrevious: false, replyLanguage: 'de', linksToRead: [], refersToPreviousAttachment,
    requestedEffects: [{ kind: 'generate_media', medium: 'image', revises: true, target: text, confidence: 0.95 }] });
  for (const [refers, requests] of [[true, 2], [false, 1]]) {
    clearInterpretationCache();
    const f = await fixture(t, undefined, { ...env, MELO_MOCK_RESPONSE: answer(refers) });
    await f.send('first');
    await f.send('second', { content: text, imageTask: undefined });
    assert.equal(f.requests.length, requests, 'without the picture nothing is paid for');
    if (refers) { assert.equal(f.requests[1].images.length, 1, 'the delivered picture is the input'); assert.match(f.requests[1].prompt, /heller/); }
  }
});

test('a task stays the goal of every message that only resumes it', async t => {
  const reading = JSON.stringify({ taskType: 'factual', risk: 'normal', restrictions: [], needsCurrentData: false, continuesPrevious: true, replyLanguage: 'de', linksToRead: [], refersToPreviousAttachment: false, requestedEffects: [] });
  const f = await fixture(t, undefined, { MELO_INTERPRETATION: 'continuation=model', MELO_MOCK_RESPONSE: reading });
  const words = ['schreib einen Bericht', 'ja', 'weiter'];
  for (const [index, content] of words.entries()) await f.send('turn' + index, { content, imageTask: undefined });
  const { messages } = (await f.state()).chats[0];
  assert.deepEqual(messages.filter(row => row.role === 'user').map(row => row.metadata.resumesTask), [undefined, true, true], 'a first message resumes nothing');
  assert.equal(messages.at(-1).metadata.completion.task.original, words.join('\n'));
});

test('an older picture is left alone when the answer after it supplied something else', async () => {
  const chat = { id: 'c', messages: [{ id: 'a', role: 'user', attachments: [{ kind: 'image', url: dataUrl(red) }] }, { id: 'b', role: 'assistant' }, { id: 'c', role: 'user', content: 'x' }, { id: 'd', role: 'assistant', attachments: [{ kind: 'link', url: 'https://example.com' }] }] };
  const follow = messages => imageFollowUpAttachments({ chat: { ...chat, messages }, content: 'fasse das zusammen', attachments: [], reading: { modes: { continuation: 'model' }, ok: true, value: { refersToPreviousAttachment: true } } });
  assert.deepEqual(await follow(chat.messages), []); assert.equal((await follow(chat.messages.slice(0, 3))).length, 1);
});

test('a message stopped while it is read is saved as it was written', async t => {
  for (const [families, content] of [['restrictions=model', 'schau http://127.0.0.1:9/seite an'], ['continuation=model', 'http://127.0.0.1:9/seite bitte']]) {
    const controller = new AbortController(), f = await fixture(t, () => { controller.abort(); return { status: 500 }; }, { MELO_INTERPRETATION: families, MELO_MOCK_RESPONSE: '' });
    await assert.rejects(f.send('stopped', { content, imageTask: undefined, signal: controller.signal }));
    // The caller returns at once; the turn ends behind it.
    await scheduleChatTurn({ home: f.home, chatId: 'chat' }, async () => {});
    assert.equal(f.requests.length, 1, 'only the reading was asked for');
    const [message] = (await f.state()).chats[0].messages;
    assert.deepEqual([message?.role, message?.content], ['user', content]);
  }
});

test('each picture waits for consecutive readings, honors a late withdrawal and keeps successful receipts', async t => {
  const { beginSupplements, addSupplement, endSupplements, readSupplements } = await import('./supplements.js');
  const { limitsFound } = await import('../../testSupport/messageReading.js');
  for (const stop of [true, false]) {
    const f = await fixture(t), id = 'delayed-' + stop;
    const run = beginSupplements('chat', f.context(id), 'two pictures');
    t.after(() => endSupplements('chat', run));
    const first = Promise.withResolvers(), second = Promise.withResolvers();
    readSupplements('chat', f.context(id), text => text === 'one' ? first.promise : second.promise);
    const accepted = [];
    let deferred = false, firstDone = false, secondDone = false;
    const add = text => accepted.push(!!addSupplement('chat', text, { home: f.home, requestId: id, supplementId: text }));
    const started = [];
    const send = () => f.send(id, { content: 'two pictures', imageTask: { action: 'generate', count: 2 },
      sseEmitter: (kind, event) => {
        if (event?.kind === 'operation' && event.status === 'running' && event.name === 'image') started.push([firstDone, secondDone]);
      },
      onDelta: async () => {
        if (deferred) return;
        deferred = true;
        add('one');
        setImmediate(() => {
          add('two');
          firstDone = true;
          first.resolve(limitsFound('delete'));
          setImmediate(() => {
            secondDone = true;
            second.resolve(limitsFound(stop ? 'noTools' : 'move'));
          });
        });
      } });
    const result = await send();
    assert.deepEqual(accepted, [true, true]);
    assert.equal(f.requests.length, stop ? 1 : 2);
    assert.deepEqual(started, stop ? [[false, false]] : [[false, false], [true, true]]);
    if (stop) {
      assert.equal(result.outcome, 'partial');
      assert.equal(result.assistantMessage.metadata.completion.completedSteps, 1);
      assert.equal((await send()).outcome, 'partial');
      assert.equal(f.requests.length, 1);
    }
    endSupplements('chat', run);
  }
});

test('an unread or superseding supplement never silently continues a batch selected before it', async t => {
  const { beginSupplements, addSupplement, endSupplements, readSupplements } = await import('./supplements.js');
  const { limitsFound } = await import('../../testSupport/messageReading.js');
  const changed = limitsFound();
  changed.modes.authorization = 'model';
  changed.value.effects = [{ kind: 'generate_media', medium: 'image', verified: true, current: true, confidence: 1 }];
  for (const [id, reading] of [['no-reader', null], ['unread', { modes: { restrictions: 'model' }, ok: false }], ['changed', changed]]) {
    const f = await fixture(t), run = beginSupplements('chat', f.context(id), 'two pictures');
    t.after(() => endSupplements('chat', run));
    if (reading) readSupplements('chat', f.context(id), async () => reading);
    const result = await f.send(id, { content: 'two pictures', imageTask: { action: 'generate', count: 2 }, onDelta: async () => {
      addSupplement('chat', 'change', { home: f.home, requestId: id, supplementId: 'a' });
    } });
    assert.equal(f.requests.length, 1, id);
    assert.equal(result.outcome, 'partial', id);
    endSupplements('chat', run);
  }
});

test('one refused edit is retried by identity, never the successful neighbours or the same parent twice', async t => {
  const f = await fixture(t, n => n === 2 ? {status:400} : {bytes:blue});
  const attachments = [red,blue,red].map((bytes,i) => ({id:'input-'+i,kind:'image',url:dataUrl(bytes)}));
  const first = await f.send('batch',{attachments,imageTask:{action:'edit',count:3,separately:true}});
  assert.equal(f.requests.length,3);
  const retry={content:'again',imageTask:{action:'edit',count:1,retryOf:first.runId}};
  await f.send('single', retry);
  assert.equal(f.requests.length,4);
  assert.deepEqual(f.requests[3].images,[blue]);
  await assert.rejects(f.send('stale',retry),/重试/);
  assert.equal(f.requests.length,4);
});

test('unknown server outcome never becomes a missing output that is safe to retry', async t => {
  const f=await fixture(t, () => ({status:500}));
  const first=await f.send('unconfirmed',{imageTask:{action:'generate',count:1}});
  const scene=await f.scene(first.runId);
  assert.equal(scene.imageTask.retryable,0);
  await assert.rejects(f.send('again',{imageTask:{action:'generate',count:1,retryOf:first.runId}}),/重试/);
  assert.equal(f.requests.length,1);
});

test('scene API projects only unclaimed, verified image retries and never persists the grant',async t=>{
  const {handleExecutionRoutes}=await import('../../http/executionRoutes.js');
  const f=await fixture(t,n=>n===2?{status:400}:n===4?{status:500}:{bytes:blue});
  const first=await f.send('batch',{content:'逐张调亮这些照片',imageTask:{action:'edit',count:2,separately:true},
    attachments:[red,blue].map((bytes,i)=>({id:'source'+i,kind:'image',url:dataUrl(bytes)}))});
  async function sceneFor(runId) {
    let payload;
    await runWithRequestContext(f.scope,()=>handleExecutionRoutes({method:'GET'},
      {writeHead(code){assert.equal(code,200)},end(data){payload=JSON.parse(data)}},
      new URL('http://localhost/api/chat/scenes?chatId=chat&runId='+runId),f.home));
    return payload.scenes[0];
  }
  const before=await sceneFor(first.runId);
  assert.equal(before.imageTask.count,2);
  assert.equal(before.imageRetryCount,1);
  assert.equal((await f.scene(first.runId)).imageRetryCount,undefined);
  await f.send('fill',{imageTask:{action:'edit',count:1,retryOf:first.runId}});
  const claimed=await sceneFor(first.runId);
  assert.equal(claimed.imageRetryCount,0);
  assert.equal(claimed.imageRetryClaimed,true);
  const unknown=await f.send('unknown');
  assert.equal((await sceneFor(unknown.runId)).imageRetryCount,0);
  assert.equal(f.requests.length,4);
});

test('an initial image ordinal selects one input without becoming a paid output count', async t=>{
  const f=await fixture(t);
  const originals=[blue,red,await png('#00ff00')];
  const attachments=originals.map((bytes,i)=>({id:'upload'+i,kind:'image',url:dataUrl(bytes)}));
  for(const [id,content] of [['past','只调亮第五张照片'],['unknown','请编辑第2或第3张照片']]) {
    await assert.rejects(f.send(id,{content,attachments,imageTask:{action:"edit"}}),{code:'IMAGE_SELECTION_UNRESOLVED'});
    assert.equal(f.requests.length,0);
  }
  const options={content:'只调亮第二张照片',attachments,imageTask:{action:"edit"}};
  const result=await f.send('one',options);
  assert.equal(result.assistantMessage.metadata.completion.completedSteps,1);
  assert.equal((await f.send('one',options)).replayed,true);
  assert.equal(f.requests.length,1);
  assert.ok(f.requests[0].images.length===1 && f.requests[0].images[0].equals(red));
});

test('retrying a selected subset cannot reapply ordinals to the smaller set of pending inputs',async t=>{
  const f=await fixture(t,n=>n===2?{status:400}:{bytes:blue});
  const originals=[red,await png('#00ff00'),blue];
  const attachments=originals.map((bytes,i)=>({id:'input'+i,kind:'image',url:dataUrl(bytes)}));
  const initial=await f.send('selected',{content:'请逐张调亮第1、3张图片',imageTask:{action:'edit',count:2,separately:true},attachments});
  assert.equal(f.requests.length,2);
  await f.send('retry-subset',{content:'retry',imageTask:{action:'edit',count:1,retryOf:initial.runId}});
  assert.equal(f.requests.length,3);
  [red,blue,blue].forEach((bytes,i)=>assert.ok(f.requests[i].images.length===1 && f.requests[i].images[0].equals(bytes)));
});

test('selection from recent uploads cannot renumber a previously restricted set',async t=>{
  const f=await fixture(t);
  const {updateStateAtomically}=await import('../../state/stateStore.js');
  const attachments=[red,blue].map((bytes,i)=>({id:i?'c':'a',kind:'image',url:dataUrl(bytes)}));
  await runWithRequestContext(f.scope,()=>updateStateAtomically(state=>{
    state.chats[0].messages.push({id:'source',role:'user',content:'只分析第一张和第三张照片',attachments,
      metadata:{imageSelection:{order:['a','b','c'],ids:['a','c']}}});
  },{home:f.home}));
  await assert.rejects(f.send('other',{content:'只调亮第二张照片',imageTask:{action:'edit'}}),{code:'IMAGE_SELECTION_UNRESOLVED'});
  await assert.rejects(f.send('read-other',{content:'只分析第二张照片',imageTask:null}),{code:'IMAGE_SELECTION_UNRESOLVED'});
  assert.equal(f.requests.length,0);
  await f.send('allowed',{content:'只调亮第三张照片',imageTask:{action:'edit'}});
  assert.equal(f.requests.length,1);
  assert.ok(f.requests[0].images.length===1 && f.requests[0].images[0].equals(blue));
});

test('image plans reject truncated and malformed batches before dispatch, never skip a missing input',async t=>{
  const f=await fixture(t,undefined,{MELO_CONTEXT_BUDGET_TOKENS:'65536'});
  const all=Array.from({length:9},(_,i)=>({id:'photo'+i,kind:'image',url:dataUrl(i%2?blue:red)}));
  const send=(id,attachments)=>f.send(id,{content:'逐张调整这些照片的亮度',imageTask:{action:"edit",count:8,separately:true},attachments});
  const low=await fixture(t,undefined,{MELO_CONTEXT_BUDGET_TOKENS:'4096'});
  const blocked=await low.send('limited',{content:'逐张调整这些照片的亮度',imageTask:{action:"edit",count:8,separately:true},attachments:all.slice(0,8)});
  assert.notEqual(blocked.outcome,'completed');
  assert.equal(low.requests.length,0);
  for(const [id,attachments] of [
    ['overflow',all],['gap',[all[0],{...all[1],url:''},all[2]]],
    ['mixed',[{id:'other',kind:'link',url:'data:application/pdf;base64,YQ=='},...all.slice(0,8)]],
  ]) {
    await assert.rejects(send(id,attachments),{code:'IMAGE_INPUTS_INCOMPLETE'});
    assert.equal(f.requests.length,0);
  }
  const ok=await send('fits',all.slice(0,8));
  assert.equal(f.requests.length,8,ok.assistantMessage?.content?.slice(0,220));
  assert.equal(ok.assistantMessage.metadata.completion.completedSteps,8);
});

test('a group confirmation cannot change upload positions or authorize a smaller replacement batch', async t=>{
  const {beginSupplements,addSupplement,endSupplements,readSupplements}=await import('./supplements.js');
  const {parseInterpretation}=await import('../../../shared/agent/interpretation/parse.js');
  const content='只逐张调亮第一张和第三张照片';
  for (const [id,text,count] of [['same','仍然只处理第一张和第三张照片',2],['narrow','只处理第一张照片',1]]) {
    const f=await fixture(t,n=>{
      if(n===1)assert.ok(addSupplement('chat',text,{home:f.home,requestId:id,supplementId:'amendment'}));
      return {bytes:blue};
    });
    const run=beginSupplements('chat',f.context(id),content);
    t.after(()=>endSupplements('chat',run));
    // Even an erroneous model confirmation must be unable to rebind the images.
    readSupplements('chat',f.context(id),async message=>({text:message,modes:{authorization:'model',restrictions:'model'},
      ...parseInterpretation(JSON.stringify({taskType:'creative',risk:'normal',restrictions:[],needsCurrentData:false,
        continuesPrevious:true,replyLanguage:'zh-CN',refersToPreviousAttachment:false,linksToRead:[],
        requestedEffects:[{kind:'generate_media',medium:'image',revises:true,target:message,
          imageGrouping:'each',imagePlanUpdate:'confirm',confidence:0.98}]}),{text:message})}));
    const originals=[blue,await png('#00ff00'),red];
    const attachments=originals.map((bytes,i)=>({id:'source'+i,kind:'image',url:dataUrl(bytes)}));
    const sent=await f.send(id,{content,imageTask:{action:'edit',separately:true,count:2},attachments});
    assert.equal(f.requests.length,count,id);
    f.requests.forEach((r,i)=>assert.deepEqual(r.images,[originals[i*2]]));
    assert.equal(sent.assistantMessage.metadata.completion.reason,count===1?'IMAGE_PLAN_CHANGED':'IMAGE_SAVED');
  }
});

test('a mask cannot follow a different subject of the same size',async t=>{
  const f=await fixture(t);
  const attachments=[blue,red].map((bytes,i)=>({id:'photo'+i,kind:'image',url:dataUrl(bytes)}));
  const task={action:'edit',mask:dataUrl(blue),maskSourceId:'photo0'};
  for(const [id,fields] of [['swap',{references:[{role:'subject',attachmentId:'photo1'}]}],['wrong-source',{maskSourceId:'photo1'}]]){
    await assert.rejects(f.send(id,{content:'Adjust this region',attachments,imageTask:{...task,...fields}}),{code:'IMAGE_MASK_SOURCE_CHANGED'});
    assert.equal(f.requests.length,0);
  }
});

test('a narrower scope still stops a batch when the supplement requests no new effect',async t=>{
  const {beginSupplements,addSupplement,endSupplements,readSupplements}=await import('./supplements.js');
  const {limitsFound}=await import('../../testSupport/messageReading.js');
  for(const [id,note,reason] of [['limit','总共只要一张','IMAGE_PLAN_CHANGED'],
    ['stop','不要再修改照片','IMAGE_PERMISSION_REVOKED'],['same','逐张继续','IMAGE_SAVED']]){
    const f=await fixture(t,n=>{
      if(n===1)assert.ok(addSupplement('chat',note,{home:f.home,requestId:id,supplementId:'update'}));
      return {bytes:blue};
    });
    const run=beginSupplements('chat',f.context(id),'edit both individually');
    t.after(()=>endSupplements('chat',run));
    readSupplements('chat',f.context(id),async()=>limitsFound());
    const attachments=[blue,red].map((bytes,i)=>({id:'source'+i,kind:'image',url:dataUrl(bytes)}));
    const result=await f.send(id,{attachments,imageTask:{action:'edit',count:2,separately:true}});
    assert.equal(f.requests.length,id==='same'?2:1);
    assert.equal(result.assistantMessage.metadata.completion.reason,reason);
  }
});

test('retry eligibility is bound to the original account and exact source bytes', async t=>{
  const f=await fixture(t,n=>n===2?{status:400}:{bytes:blue});
  const {imageRetryCount}=await import('./imageTurnState.js');
  const {getResolvedConfig}=await import('../../config.js');
  const uploads=[red,blue].map((bytes,i)=>({id:'source'+i,kind:'image',url:dataUrl(bytes)}));
  const first=await f.send('edits',{content:'Increase exposure',imageTask:{action:'edit',count:2,separately:true},attachments:uploads});
  const config=await runWithRequestContext(f.scope,()=>getResolvedConfig());
  const original=(await f.state()).chats[0].messages.find(m=>m.role==='user'&&m.metadata.runId===first.runId);
  assert.equal(imageRetryCount(original,config),1);
  const changed=structuredClone(config);
  changed.llmProfiles.fixture.apiKey='fixture-other';
  assert.equal(imageRetryCount(original,changed),0);
  const swapped=structuredClone(original);
  swapped.attachments[1].url=dataUrl(red);
  assert.equal(imageRetryCount(swapped,config),0);
  assert.equal(f.requests.length,2);
});

test('a different inspection connection invalidates a rejected edit before another provider can see it',async t=>{
  const f=await fixture(t,()=>({status:400}));
  const {imageRetryCount}=await import('./imageTurnState.js');
  const {getResolvedConfig}=await import('../../config.js');
  const {readFile}=await import('node:fs/promises');
  const path=join(f.home,'config.json'), saved=JSON.parse(await readFile(path,'utf8'));
  saved.llmProfiles.viewer={...saved.llmProfiles.fixture,id:'viewer',name:'viewer',model:'vision-test',apiKey:'viewer-test-key'};
  saved.imageSettings.visionProfileId='viewer';
  await writeFile(path,JSON.stringify(saved));
  const result=await f.send('one-edit',{content:'Increase exposure',attachments:[{id:'small',kind:'image',url:dataUrl(red)}],
    imageTask:{action:'edit',count:1,inspect:true}});
  const config=await runWithRequestContext(f.scope,()=>getResolvedConfig());
  const source=(await f.state()).chats[0].messages.find(m=>m.role==='user'&&m.metadata.runId===result.runId);
  assert.equal(imageRetryCount(source,config),1);
  for(const [key,value] of [['baseUrl','https://fixture.invalid'],['model','other'],['apiKey','another-credential']]){
    const changed=structuredClone(config);
    changed.llmProfiles.viewer[key]=value;
    assert.equal(imageRetryCount(source,changed),0,key);
    assert.throws(()=>restoreImageRetry({messages:[source]},{retryOf:result.runId,count:1},changed),{code:'IMAGE_PLAN_CLOSED'});
  }
  assert.equal(f.requests.length,1);
});
