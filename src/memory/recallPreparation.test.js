import assert from 'node:assert/strict';
import test from 'node:test';
import {createRecallPreparation} from './recallPreparation.js';

test('idle preparation is local, scoped, coalesced and disposable',async()=>{
  const queued=[],warmed=[],released=[];
  const schedule=createRecallPreparation({
    enqueue:work=>queued.push(work),
    create:modelDir=>({modelDir,warm:async()=>warmed.push(modelDir),releaseUnused:()=>released.push(modelDir)}),
    room:()=>true,
  });
  const data={home:'/store',env:{MELO_EMBED_MODEL_DIR:'alpha'},available:()=>true,enabled:true};
  for (const change of [{enabled:false},{env:{MELO_MEMORY_RUNTIME:'0'}},{env:{MELO_EMBED_PROVIDER:'external'}},{available:()=>false}]) {
    schedule({...data,...change});
    while(queued.length)await queued.shift()();
  }
  assert.deepEqual(warmed,[]);
  const more={...data,env:{...data.env}};
  schedule(data);schedule(more);
  more.env.MELO_EMBED_MODEL_DIR='other';
  assert.equal(queued.length,1);
  await queued.shift()();
  assert.deepEqual(warmed,['alpha']);
  schedule(data);assert.equal(queued.length,0);
  schedule({...data,env:{MELO_EMBED_MODEL_DIR:'beta'}});
  schedule({...data,enabled:false});
  while(queued.length)await queued.shift()();
  assert.deepEqual(warmed,['alpha']);
  assert.ok(released.includes('alpha'));
});

test('deferred model preparation does not run under memory pressure or after a failed lookup',async()=>{
  for(const [room,available] of [[()=>false,()=>true],[()=>true,()=>{throw Error('unavailable')}]]) {
    const queue=[];let calls=0;
    const schedule=createRecallPreparation({room,enqueue:f=>queue.push(f),create:()=>({warm(){calls++},releaseUnused(){}})});
    schedule({env:{},enabled:true,available});
    for(const f of queue)await f();
    assert.equal(calls,0);
  }
});

test('the empty shortcut never consults another open account or skips a newly added candidate',async t=>{
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {join}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const {hasMemoryCandidates,withMemoryHome,upsertMemory}=await import('./store.js');
  const dir=await mkdtemp(join(tmpdir(),'melo-candidates-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  assert.equal(hasMemoryCandidates(dir),false);
  withMemoryHome(dir,()=>{
    assert.equal(hasMemoryCandidates(dir),false);
    assert.equal(hasMemoryCandidates(join(dir,'different')),null);
    upsertMemory({id:'sample',namespace:'agent:test',kind:'session-fact',text:'material'});
    assert.equal(hasMemoryCandidates(dir),true);
  });
  assert.equal(hasMemoryCandidates(dir),true);
});
