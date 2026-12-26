import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { handleDomainRoutes } from './domainRoutes.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { runWithRequestContext } from '../runtime/requestScope.js';
import { reserveTaskOperation } from '../services/task/operationLedger.js';

test('manual reconciliation verifies the local peer, exact task, current receipt and user confirmation', async t=>{
  const home=await mkdtemp(join(tmpdir(),'melo-task-route-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const ctx=createRequestContext({home});
  const opts={home,taskId:'task',tool:{id:'write',effect:'write'},args:{file:'test'}};
  const pending=reserveTaskOperation(opts);
  async function call(body,{address='127.0.0.1',authorization,origin=true}={}) {
    const url=new URL(body?'/api/tasks/operations/retry':'/api/tasks/operations?taskId=task','http://localhost');
    let reads=0,status,data;
    const request={method:body?'POST':'GET',headers:{authorization,'x-forwarded-for':'127.0.0.1'},socket:{remoteAddress:address},
      async *[Symbol.asyncIterator]() { reads++; yield Buffer.from(JSON.stringify(body)); }};
    const response={writeHead(code){status=code;},end(bytes){data=JSON.parse(bytes);}};
    const authorize=()=>{if(!origin)status=403;return origin;};
    await runWithRequestContext(ctx,()=>handleDomainRoutes(request,response,url,authorize));
    return {reads,status,data};
  }
  const [row]=(await call()).data.operations;
  const post={taskId:'task',key:row.key,confirm:'verified-not-applied'};
  assert.equal(row.status,'running');assert.equal(row.retryAllowed,false);
  await assert.rejects(call(post),{code:'OPERATION_RUNNING',statusCode:409});
  pending.finish({ok:false,meta:{aborted:true}});
  for(const option of [{address:'192.0.2.10'}, {address:'::ffff:192.0.2.10'}, {authorization:'Bearer remote'}, {origin:false}]){
    for(const body of [undefined,post]){
      const result=await call(body,option);
      assert.equal(result.status,403);assert.equal(result.reads,0);
    }
  }
  assert.equal((await call({...post,confirm:''})).status,400);
  await assert.rejects(call({...post,taskId:'other'}),{statusCode:409});
  assert.equal((await call(undefined,{address:'::ffff:127.0.0.1'})).data.operations[0].retryAllowed,true);
  assert.deepEqual((await call(post,{address:'::1'})).data,{ok:true});
  await assert.rejects(call(post),{statusCode:409});
  assert.deepEqual((await call()).data.operations,[]);
});
