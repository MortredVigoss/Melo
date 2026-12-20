import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {executeTool} from '../testSupport/directAgentFixture.js';
import { updateStateAtomically } from '../state/stateStore.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { listTaskOperations, releaseTaskOperation } from '../services/task/operationLedger.js';

test('invalid image input and missing API setup never become pending external operations',async t=>{
  const {imageTool}=await import('./builtins/imageTool.js');
  const home=await mkdtemp(join(tmpdir(),'melo-image-ticket-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const requestContext={...createRequestContext({home,chatId:'example'}),turnBinding:{role:'main',project:null,taskId:'task'}};
  for (const prompt of ['', 'draw']) {
    const result=await executeTool(imageTool,{action:'generate',engine:'openai-api',prompt},
      {requestContext,workspacePath:home,config:{},toolCallId:'call-'+prompt});
    assert.equal(result.ok,false);
    assert.equal(result.meta.executionStarted,false);
    assert.equal(listTaskOperations('task',home).length,0);
  }
});

test('cancelling the wait cannot release a task write while the tool is still active',async t=>{
  const home=await mkdtemp(join(tmpdir(),'melo-live-ticket-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const requestContext={...createRequestContext({home,chatId:'example'}),turnBinding:{role:'main',project:null,taskId:'task'}};
  const start=Promise.withResolvers(), stop=Promise.withResolvers(), controller=new AbortController();
  const tool={id:'fixture_slow',effect:'write',requiresPermission:false,observesOwnLifecycle:true,
    async run(){ start.resolve(); await stop.promise; return {ok:true,output:'done'}; }};
  const pending=executeTool(tool,{},{requestContext,workspacePath:home,signal:controller.signal});
  await start.promise;
  controller.abort();
  try {
    assert.equal((await pending).ok,false);
    const [receipt]=listTaskOperations('task',home);
    assert.ok(receipt?.uncertain);
    assert.throws(()=>releaseTaskOperation('task',receipt.key,home),{code:'OPERATION_RUNNING'});
  } finally { stop.resolve(); }
  await new Promise(resolve=>setImmediate(resolve));
  const [after]=listTaskOperations('task',home);
  assert.ok(after?.uncertain);
  assert.equal(releaseTaskOperation('task',after.key,home).ok,true);
});

test('a task replay returns its original receipt and a changed payload cannot dispatch',async t=>{
  const {createTurnEffects}=await import('../runtime/turnEffects.js');
  const home=await mkdtemp(join(tmpdir(),'melo-identity-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const requestContext={...createRequestContext({home,chatId:'example'}),turnEffects:createTurnEffects(),
    turnBinding:{role:'main',project:null,taskId:'task'}};
  let hits=0;
  const tool={id:'fixture_publish',effect:'write',requiresPermission:false,
    run:async()=>({ok:true,output:'sent '+ ++hits})};
  const send=(toolCallId,n)=>executeTool(tool,{n},{requestContext,workspacePath:home,toolCallId});
  assert.equal((await send('one',1)).ok,true);
  assert.equal((await send('one',1)).meta.replayed,true);
  assert.equal((await send('one',2)).error,'OPERATION_ID_CONFLICT');
  assert.equal(hits,1);
  assert.equal((await send('two',2)).ok,true);
  assert.equal(hits,2);
});

test('turn-bound tool calls do not wait behind the full-state write queue', async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-bound-tool-'));
  let release, entered;
  const gate = new Promise(r => { release = r; });
  const ready = new Promise(r => { entered = r; });
  t.after(async () => { release(); await locked; await rm(home, {recursive:true,force:true}); });
  const locked = updateStateAtomically(async () => { entered(); await gate; }, { home });
  await ready;
  const context = Object.freeze({ ...createRequestContext({ home, chatId:'chat',requestId:'turn' }), turnBinding:{role:'custom',project:null,taskId:null} });
  const result = await Promise.race([
    executeTool({id:'read-probe',requiresPermission:false,run:async (_, {requestContext}) => ({ok:true,output:requestContext.permissionScope.role})}, {}, { requestContext:context }),
    new Promise((_, reject) => { const timer=setTimeout(()=>reject(new Error('tool waited for state lock')),500);timer.unref(); }),
  ]);
  assert.equal(result.output,'custom');
  release(); await locked;
});

test('task repair runs observe changed files and can rebuild after a known failure', async t => {
  const {writeFile} = await import('node:fs/promises');
  const {bashTool} = await import('./builtins/bashTool.js');
  const {resolveFileSafety} = await import('../safety/fileSafetyGate.js');
  const home = await mkdtemp(join(tmpdir(), 'melo-task-rebuild-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  await writeFile(join(home,'package.json'),JSON.stringify({scripts:{build:'cat generated.txt'}}));
  const requestContext=Object.freeze({...createRequestContext({home,chatId:'chat',requestId:'turn'}),turnBinding:{role:'main',project:null,taskId:'task'}});
  const run = toolCallId => executeTool(bashTool,{command:'npm run build'}, {requestContext,workspacePath:home,toolCallId,
    sseEmitter:(event,payload)=>{if(event==='tool_permission')resolveFileSafety(payload.requestId,'once');}});
  const failed = await run('first');
  assert.equal(failed.ok,false);
  assert.ok(Number.isInteger(failed.meta.exitCode));
  await writeFile(join(home,'generated.txt'),'fresh output');
  const repaired=await run('second');
  assert.equal(repaired.ok,true);
  assert.match(repaired.output,/fresh output/);
  await writeFile(join(home,'generated.txt'),'newer output');
  assert.match((await run('third')).output,/newer output/);
  assert.equal((await run('third')).meta.replayed,true);
});
