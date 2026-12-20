import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reserveTaskOperation, listTaskOperations, releaseTaskOperation } from './operationLedger.js';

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
