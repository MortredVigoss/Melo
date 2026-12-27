import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workRecord } from '../../../shared/agent/askUser.js';
import { pendingWorkScope, savePendingWork, readPendingWork } from './pendingQuestion.js';

const q = { id: 'q', role: 'assistant', choices: { kind: 'question', question: 'When?', options: [{ label: 'Early' }, { label: 'Late' }] } };
const reply = { id: 'answer', role: 'user', content: 'Early' };
const chat = { id: 'chat', projectId: 'p', messages: [q, reply] };
const binding = { chat, agentId: 'reader', agent: { contextSources: { history: true } },
  connection: { activeLlmProfileId: 'service', model: 'm', apiKey: 'fixture-only', baseUrl: 'https://example.invalid' },
  capabilityScope: { capabilities: { readFiles: true, mcpServers: ['calendar'] } } };

test('only the current question can supply local work, with the same recipient and permissions', async t => {
  const home = await mkdtemp(join(tmpdir(), 'pending-question-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const scope = pendingWorkScope(binding);
  const record = workRecord({ scope, messageId: q.id, effects: { successful: ['done'], uncertain: ['unconfirmed'] },
    observations: [{ type: 'tool', executed: true, effect: 'read', name: 'calendar', output: 'private fixture' }] });
  assert.doesNotMatch(JSON.stringify(record), /fixture-only|example\.invalid/);
  await savePendingWork(home, chat.id, record);
  const resume = await readPendingWork(home, chat, reply.id);
  assert.match(resume(scope).instructions, /private fixture/);
  for (const change of [{agentId:'replacement'}, {chat:{...chat,projectId:null}}, {agent:{contextSources:{history:false}}},
    {connection:{...binding.connection,activeLlmProfileId:'other'}}, {connection:{...binding.connection,baseUrl:'https://elsewhere.invalid'}},
    {connection:{...binding.connection,model:'new'}}, {capabilityScope:{capabilities:{readFiles:true,mcpServers:[]}}}, {location:false}, {grants:['project-grant']}]) {
    const restricted = resume(pendingWorkScope({...binding,...change}));
    assert.equal(restricted.instructions, null);
    assert.deepEqual(restricted.observations, []);
    assert.deepEqual(restricted.effects, {successfulEffects:['done'], uncertainEffects:['unconfirmed'], continued:true});
  }
  for (const previous of [[q, {role:'assistant',id:'new'}], [q, {role:'user',id:'sync'}], [{...q,choices:null}], [{...q,id:'new'}], []]) {
    assert.equal(await readPendingWork(home, {...chat,messages:[...previous,reply]}, reply.id), null);
  }
  assert.equal(await readPendingWork(home, chat, 'other'), null);
  assert.equal(typeof await readPendingWork(home, {...chat,messages:[q,{role:'assistant',kind:'tool-trace'},reply]}, reply.id), 'function');
});

test('a local failed delivery keeps the question pending only for its own retry', async t => {
  const home = await mkdtemp(join(tmpdir(), 'question-delivery-'));
  t.after(() => rm(home, {recursive:true,force:true}));
  const scope = pendingWorkScope(binding);
  await savePendingWork(home, chat.id, workRecord({ scope, messageId: q.id, effects: { successful:['written'] },
    observations: [{type:'tool',executed:true,ok:true,name:'test',output:'first attempt'}] }));
  const prior = {...reply, id:'user1', metadata:{runId:'one'}};
  const failed = {id:'err1', role:'assistant',metadata:{runId:'one',executionError:'PROVIDER_ERROR'}};
  const resume = (...history) => readPendingWork(home,{...chat,messages:[q,...history,reply]},reply.id);
  const pending = await resume(prior,failed);
  assert.match(pending(scope).instructions,/first attempt/);
  assert.equal(pending('other').instructions,null);
  assert.deepEqual(pending('other').effects.successfulEffects,['written']);
  assert.equal(await resume({...prior,content:'Another choice'},failed),null);
  assert.equal(await resume({...prior,attachments:[{id:'another-image'}]},failed),null);
  assert.equal(await resume({...prior,senderId:'another-sender'},failed),null);
  assert.equal(await resume(prior,{...failed,metadata:{runId:'different',executionError:'failure'}}),null);
  assert.equal(await resume(prior,failed,{role:'assistant',id:'new'}),null);
});

test('saved work is local to the actual account even when a connection is edited in place', async t=>{
  const home=await mkdtemp(join(tmpdir(),'question-account-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const marker='local-only-fixture';
  for(const [authMode,field] of [['api-key','apiKey'],['codex','accountId']]) {
    const scoped=(value,model='m')=>pendingWorkScope({...binding,connection:{...binding.connection,model,authMode,[field]:value}});
    const scope=scoped('first');
    const saved=workRecord({scope,messageId:q.id,effects:{successful:['same-action']},
      observations:[{type:'tool',executed:true,effect:'read',name:'calendar',output:marker}]});
    await savePendingWork(home,chat.id,saved);
    const restore=await readPendingWork(home,chat,reply.id);
    assert.ok(restore(scoped('first')).instructions.includes(marker));
    for(const changed of [scoped('second'),scoped('first','m2'),scoped('')]) {
      const result=restore(changed);
      assert.equal(result.instructions,null);
      assert.deepEqual(result.observations,[]);
      assert.deepEqual(result.effects.successfulEffects,['same-action']);
    }
    assert.ok(!JSON.stringify(saved).includes('first'));
  }
});
