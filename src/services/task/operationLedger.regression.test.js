import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reserveTaskOperation, listTaskOperations, releaseTaskOperation } from './operationLedger.js';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'melo-operation-retry-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, taskId: 'task', tool: { id: 'bash', requiresPermission: false }, args: { command: 'npm run build' } };
}
test('new invocation reruns build; retransmission of that invocation replays', async t => {
  const options = await fixture(t);
  reserveTaskOperation({ ...options, invocationId: 'turn:one' }).finish({ ok: true, output: 'old' });
  const next = reserveTaskOperation({ ...options, invocationId: 'turn:two' });
  assert.equal(next.result, undefined);
  next.finish({ ok: true, output: 'new' });
  assert.match(reserveTaskOperation({ ...options, invocationId: 'turn:two' }).result.output, /new/);
});
test('known process exit failure can be retried by a new invocation', async t => {
  const options = await fixture(t);
  reserveTaskOperation({ ...options, invocationId: 'one' }).finish({ ok: false, meta: { exitCode: 1 } });
  const retry = reserveTaskOperation({ ...options, invocationId: 'two' });
  assert.equal(retry.result, undefined);
  retry.finish({ ok: true });
});
test('provably unstarted operation does not leave an uncertain receipt', async t => {
  const options = await fixture(t);
  reserveTaskOperation(options).finish({ ok: false, meta: { aborted: true, executionStarted: false } });
  const retry = reserveTaskOperation(options);
  assert.equal(retry.result, undefined);
  retry.finish({ ok: true });
});
test('unknown side effects still block even under a new call id', async t => {
  const options = await fixture(t);
  reserveTaskOperation({ ...options, invocationId: 'one' }).finish({ ok: false, meta: { aborted: true, executionStarted: true } });
  assert.equal(reserveTaskOperation({ ...options, invocationId: 'two' }).result.error, 'OPERATION_UNCERTAIN');
});
test('plain file reads are repeatable but shell metacharacters are never bypassed', async t => {
  const options = await fixture(t);
  for (const command of ['cat foo.js', 'ls -la', 'pwd']) {
    assert.equal(reserveTaskOperation({ ...options, args: { command } }), null);
  }
  const ticket = reserveTaskOperation({ ...options, args: { command: 'cat foo.js > bar.js' } });
  assert.ok(ticket);
  ticket.finish({ ok: false });
});

test('identity and canonical payload agree across pending, completion and retransmission', async t => {
  const base = {...await fixture(t), invocationId:'turn:call', args:{command:'build',options:{b:2,a:1}}};
  const ticket=reserveTaskOperation(base);
  const changed = {...base, args:{command:'different'}};
  assert.equal(reserveTaskOperation(changed).result?.error, 'OPERATION_ID_CONFLICT');
  const [pending]=listTaskOperations(base.taskId,base.home);
  assert.throws(()=>releaseTaskOperation(base.taskId,pending.key,base.home),{code:'OPERATION_RUNNING'});
  ticket.finish({ok:true,output:'expected'});
  assert.equal(reserveTaskOperation({...base,args:{options:{a:1,b:2},command:'build'}}).result.meta.replayed,true);
  assert.equal(reserveTaskOperation(changed).result?.error, 'OPERATION_ID_CONFLICT');
  assert.equal(reserveTaskOperation({...base,workspacePath:'elsewhere'}).result?.error,'OPERATION_ID_CONFLICT');
  const separate = reserveTaskOperation({...changed,taskId:'other'});
  assert.equal(separate.result,undefined);
  separate.finish({ok:true});
});

test('a denied flag after the effect began cannot erase an uncertain receipt', async t=>{
  const base=await fixture(t);
  reserveTaskOperation({...base,invocationId:'one'}).finish({ok:false,meta:{executionStarted:true,denied:true}});
  assert.equal(reserveTaskOperation({...base,invocationId:'two'}).result?.error,'OPERATION_UNCERTAIN');
  const [unknown]=listTaskOperations(base.taskId,base.home);
  assert.equal(releaseTaskOperation(base.taskId,unknown.key,base.home).ok,true);
  const approved=reserveTaskOperation({...base,invocationId:'three'});
  assert.equal(approved.result,undefined);
  approved.finish({ok:true});
});

test('declared writes retain receipts independently of prompt and concurrency settings',async t=>{
  const base={...await fixture(t),tool:{id:'publish',effect:'write',requiresPermission:false,concurrency:true}};
  const ticket=reserveTaskOperation(base);
  assert.ok(ticket);
  ticket.finish({ok:true,output:'private response'});
  const replay=reserveTaskOperation(base).result;
  assert.equal(replay.meta.replayed,true);
  assert.doesNotMatch(JSON.stringify(replay),/private response/);
});

test('a live call and an uncertain call are distinct, old release tokens cannot unlock a later attempt',async t=>{
  const base = {...await fixture(t),invocationId:'repeat'};
  const pending=reserveTaskOperation(base);
  const [first]=listTaskOperations(base.taskId,base.home);
  assert.equal(first.status,'running');
  assert.equal(first.retryAllowed,false);
  assert.equal(reserveTaskOperation(base).result.error,'OPERATION_RUNNING');
  pending.finish({ok:false,meta:{aborted:true,executionStarted:true}});
  const [unknown]=listTaskOperations(base.taskId,base.home);
  assert.equal(unknown.status,'uncertain');
  assert.equal(unknown.retryAllowed,true);
  releaseTaskOperation(base.taskId,unknown.key,base.home);
  const next=reserveTaskOperation(base);
  next.finish({ok:false,meta:{aborted:true,executionStarted:true}});
  pending.finish({ok:true,output:'late'});
  const [fresh]=listTaskOperations(base.taskId,base.home);
  assert.notEqual(fresh.key,unknown.key);
  assert.equal(fresh.status,'uncertain');
  assert.throws(()=>releaseTaskOperation(base.taskId,unknown.key,base.home));
  assert.equal(reserveTaskOperation(base).result.error,'OPERATION_UNCERTAIN');
});
test('unconfirmed publication cannot be cleared by a generic no-effect click',async t=>{
  const base = {...await fixture(t),tool:{id:'file_edit',requiresPermission:true}};
  const ticket=reserveTaskOperation(base);
  ticket.finish({ok:false,error:'FILE_OUTCOME_UNKNOWN',meta:{outcome:'uncertain',executionStarted:true,
    operationId:'private-id',backupOperationId:'12345678-1234-1234-1234-123456789abc',path:'/private/a',recoveryPath:'../secret'}});
  const [row]=listTaskOperations(base.taskId,base.home);
  assert.equal(row.status,'uncertain');
  assert.equal(row.retryAllowed,false);
  assert.throws(()=>releaseTaskOperation(base.taskId,row.key,base.home),{code:'FILE_OUTCOME_UNKNOWN'});
  const replay=reserveTaskOperation(base).result;
  assert.equal(replay.error,'FILE_OUTCOME_UNKNOWN');
  assert.equal(replay.meta.backupOperationId,'12345678-1234-1234-1234-123456789abc');
  assert.doesNotMatch(JSON.stringify([row,replay]),/private|secret/);
});

test('uncertain file receipts survive a fresh reservation without exposing evidence to another member',async t=>{
  const operationId='787e5253-32f4-4722-a249-6b89df209987';
  const recoveryPath='notes/.melo-publish-'+operationId+'.tmp';
  const base={...await fixture(t),tool:{id:'file_restore',requiresPermission:true},args:{operationId},
    invocationId:'direct:one',receiptScope:['chat','lead',{role:'main',workspace:{inode:'111'}},'member-A']};
  const ticket=reserveTaskOperation(base);
  ticket.finish({ok:false,error:'FILE_OUTCOME_UNKNOWN',meta:{
    outcome:'uncertain',executionStarted:false,operationId,published:true,path:'notes/current',recoveryPath}});
  const replay=reserveTaskOperation({...base,invocationId:'direct:two'}).result;
  assert.equal(replay.meta.operationId,operationId);
  assert.equal(replay.meta.taskOperationId,ticket.operationId);
  assert.equal(replay.meta.recoveryPath,recoveryPath);
  assert.equal(replay.meta.published,true);
  assert.equal(replay.meta.replayed,true);
  assert.ok(replay.output.includes(recoveryPath));
  for (const receiptScope of [undefined,[...base.receiptScope.slice(0,3),'member-B'],
    ['chat','lead',{role:'main',workspace:{inode:'222'}},'member-A']]) {
    const other=reserveTaskOperation({...base,receiptScope}).result;
    assert.equal(other.error,'OPERATION_UNCERTAIN');
    assert.equal(other.meta.executionStarted,false);
    assert.doesNotMatch(JSON.stringify(other),/787e5253|notes|member-/);
  }
  const rows=listTaskOperations(base.taskId,base.home);
  assert.equal(rows.length,1);
  assert.equal(rows[0].retryAllowed,false);
  assert.equal(rows[0].operationId,operationId);
  assert.doesNotMatch(JSON.stringify(rows),/member-|inode|owner/);
});

test('cancelled waiter cannot release an adapter that ignores cancellation, and a late success is not dispatched again',async t=>{
  const {executeTool}=await import('../../testSupport/directAgentFixture.js');
  const {createRequestContext}=await import('../../runtime/requestContext.js');
  const {createTurnEffects}=await import('../../runtime/turnEffects.js');
  const {home,taskId}=await fixture(t);
  const controller=new AbortController(), started=Promise.withResolvers(), complete=Promise.withResolvers();
  const requestContext={...createRequestContext({chatId:'chat',requestId:'turn',home}),
    turnBinding:{role:'main',project:null,taskId},turnEffects:createTurnEffects()};
  let calls=0;
  const tool={id:'fixture',effect:'write',requiresPermission:false,async run(){calls++;started.resolve();return complete.promise;}};
  const run=(id,signal)=>executeTool(tool,{target:'a'},{requestContext,chatId:'chat',toolCallId:id,signal});
  const first=run('before',controller.signal);
  await started.promise;
  try {
    const [pending]=listTaskOperations(taskId,home);
    assert.equal((await run('before')).error,'OPERATION_RUNNING');
    assert.equal((await run('parallel')).error,'OPERATION_RUNNING');
    controller.abort();
    const aborted=await first;
    assert.equal(aborted.meta.aborted,true);
    assert.equal(aborted.meta.taskOperationId,pending.key);
    assert.throws(()=>releaseTaskOperation(taskId,pending.key,home),{code:'OPERATION_RUNNING'});
    assert.equal(calls,1);
  } finally { complete.resolve({ok:true,output:'do not save a plugin result'}); }
  await new Promise(resolve=>setImmediate(resolve));
  const [closed]=listTaskOperations(taskId,home);
  assert.equal(closed.status,'completed');
  const replay=await run('before');
  assert.equal(replay.ok,true);
  assert.equal(replay.meta.executionStarted,false);
  assert.equal(replay.meta.taskOperationId,closed.key);
  assert.equal(replay.meta.replayed,true);
  assert.doesNotMatch(replay.output,/plugin result/);
  assert.equal(calls,1);
});
test('independent member loops keep distinct invocations, exact retries preserve the operation id',async t=>{
  const {executeTool}=await import('../../testSupport/directAgentFixture.js');
  const {createRequestContext}=await import('../../runtime/requestContext.js');
  const {home,taskId}=await fixture(t);
  const requestContext={...createRequestContext({chatId:'chat',requestId:'turn',home}),turnBinding:{role:'main',project:null,taskId}};
  let calls=0;
  const tool={id:'fixture',effect:'write',requiresPermission:false,async run(){calls++;return {ok:true,output:'ok'};}};
  const call=(scope,file)=>executeTool(tool,{file},{requestContext,chatId:'chat',toolCallId:'id-1',operationScopeId:scope});
  const original=await call('first','a');
  assert.equal(original.meta.operationStatus,'completed');
  assert.equal((await call('first','b')).error,'OPERATION_ID_CONFLICT');
  const repeated=await call('first','a');
  assert.equal(repeated.meta.taskOperationId,original.meta.taskOperationId);
  assert.equal(repeated.meta.replayed,true);
  assert.notEqual((await call('second','b')).meta.taskOperationId,original.meta.taskOperationId);
  assert.equal(calls,2);
});

test('partly changed batches cannot be cleared as if nothing happened',async t=>{
  const base={...await fixture(t),tool:{id:'file_delete'},args:{paths:['a','b']}};
  reserveTaskOperation(base).finish({ok:false,meta:{removed:['a'],failed:['b']}});
  const [row]=listTaskOperations(base.taskId,base.home);
  assert.equal(row.status,'partial');
  assert.equal(row.retryAllowed,false);
  assert.throws(()=>releaseTaskOperation(base.taskId,row.key,base.home),{code:'OPERATION_PARTIAL'});
  assert.equal(reserveTaskOperation({...base,invocationId:'again'}).result.error,'OPERATION_PARTIAL');
});
test('legacy unknown receipts survive migration and stale callbacks cannot overwrite a replacement',async t=>{
  const base=await fixture(t);
  const {DatabaseSync}=await import('node:sqlite');
  const {createHash}=await import('node:crypto');
  const {mkdir}=await import('node:fs/promises');
  await mkdir(join(base.home,'desktop'));
  const path=join(base.home,'desktop','task-operations.sqlite');
  const key=createHash('sha256').update(JSON.stringify([base.taskId,base.tool.id,'',base.args])).digest('hex');
  const db=new DatabaseSync(path);
  db.exec('CREATE TABLE operations(key TEXT PRIMARY KEY,result TEXT)');
  db.prepare('INSERT INTO operations(key) VALUES(?)').run(key);
  db.close();
  assert.equal(reserveTaskOperation({...base,invocationId:'new'}).result.error,'OPERATION_UNCERTAIN');
  releaseTaskOperation(base.taskId,key,base.home);
  const old=reserveTaskOperation(base);
  const lost=new DatabaseSync(path);
  lost.exec("UPDATE operations SET ownerPid=NULL");
  lost.close();
  const [interrupted]=listTaskOperations(base.taskId,base.home);
  releaseTaskOperation(base.taskId,interrupted.key,base.home);
  const next=reserveTaskOperation(base);
  old.finish({ok:true});
  assert.equal(listTaskOperations(base.taskId,base.home)[0].status,'running');
  next.finish({ok:true});
});
