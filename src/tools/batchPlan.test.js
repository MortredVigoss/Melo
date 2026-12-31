import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileWriteTool } from './builtins/fileWriteTool.js';
import { fileEditTool } from './builtins/fileEditTool.js';
import { fileReadTool } from './builtins/fileReadTool.js';
import { resolveFileSafety } from '../safety/fileSafetyGate.js';
import { executeToolCalls } from '../testSupport/directAgentFixture.js';
import { createRequestContext } from '../runtime/requestContext.js';

async function run(t, {deny=false, edit=false, replace=false}={}) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'melo-publish-read-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspacePath=join(root,'workspace'), home=join(root,'data');
  await mkdir(workspacePath); await mkdir(home);
  const path=randomUUID()+'.txt', original='before', after='changed', other='independent';
  const target=join(workspacePath,path);
  await writeFile(target,original);
  await writeFile(join(workspacePath,other),'unrelated');
  const events=[];
  const tool=edit?fileEditTool:fileWriteTool;
  const publisher={...tool,async run(args,ctx){
    events.push('publish');
    const result=await tool.run(args,ctx);
    if (result.ok && replace) await writeFile(target,'concurrent change');
    return result;
  }};
  const reader={...fileReadTool,async run(args,ctx){
    events.push(args.path===other?'other':'read');
    return fileReadTool.run(args,ctx);
  }};
  const calls=[
    {id:'one',tool:publisher,args:edit?{path,old_string:original,new_string:after}:{path,content:after}},
    {id:'two',tool:reader,args:{path:'./'+path}},
    {id:'three',tool:reader,args:{path:other}},
  ];
  const results=await executeToolCalls(calls,{workspacePath,meloHome:home,
    requestContext:createRequestContext({home,chatId:'fixture',workspacePath}),
    sseEmitter:(event,data)=>{
      if(event==='tool_permission')resolveFileSafety(data.requestId,deny?'deny':'once');
    }});
  return {contents:await readFile(target,'utf8'),events,results:results.map(row=>row.result)};
}
test('refusing a producer never dispatches a dependent read or blocks an unrelated read',async t=>{
  const {contents,events,results}=await run(t,{deny:true});
  assert.equal(contents,'before');
  assert.equal(results[0].ok,false);
  assert.equal(events.includes('read'),false);
  assert.equal(results[1].error,'PREREQUISITE_NOT_MET');
  assert.equal(results[1].meta.executionStarted,false);
  assert.equal(results[2].ok,true);
});
test('a distinct read still runs after a verified write or edit and sees that exact version',async t=>{
  for(const edit of [false,true]) {
    const {contents,events,results}=await run(t,{edit});
    assert.equal(results[0].ok,true,results[0].output);
    assert.equal(contents,'changed');
    assert.equal(events.filter(event=>event==='read').length,1);
    assert.equal(results[1].ok,true,results[1].output);
    assert.ok(results[0].meta.fileVersion);
    assert.equal(results[1].meta.fileVersion,results[0].meta.fileVersion);
  }
});
test('replacement between publication and dependent read cannot disclose or certify the replacement',async t=>{
  const {contents,results}=await run(t,{replace:true});
  assert.equal(contents,'concurrent change');
  assert.equal(results[0].ok,true);
  assert.equal(results[1].ok,false);
  assert.equal(results[1].error,'STALE_CONTENT');
  assert.doesNotMatch(results[1].output,/concurrent change/);
});

test('a rejected proposal, unverified outcome or replay cannot justify a dependent read',async()=>{
  const {planBatch,publicationFor}=await import('./batchPlan.js');
  const {registerTool,getTool,unregisterTool}=await import('./registryCore.js');
  const id=randomUUID(), path=join(tmpdir(),id);
  const publish={...fileWriteTool,id};
  registerTool(publish);
  try {
    const [read]=planBatch([{id:'w',tool:null,callRef:{name:id},args:{path}},
      {id:'r',tool:fileReadTool,args:{path}}],tmpdir());
    assert.equal(read.after.index,-1);
    assert.equal(publicationFor(read.after,[]),null);
    assert.deepEqual(getTool(id).resourceAccess,publish.resourceAccess);
    assert.equal(getTool(id).run,publish.run);
    const [,dependent]=planBatch([{id:'w',tool:publish,args:{path}},
      {id:'r',tool:fileReadTool,args:{path}}],tmpdir());
    for(const meta of [{},{verified:true},{verified:true,readBack:true,replayed:true}]){
      assert.equal(publicationFor(dependent.after,[{result:{ok:true,meta}}]),null);
    }
  } finally {unregisterTool(id);}
});

test('the same resource declarations govern instructions and ordered execution in native and text protocols',async()=>{
  const {buildToolsSystemPrompt}=await import('./systemPrompt.js');
  const {planBatch}=await import('./batchPlan.js');
  const start={...fileWriteTool,id:'fixture_commit',name:'commit'};
  const check={...fileReadTool,id:'fixture_check',name:'check'};
  for(const protocol of ['responses','chat-completions','anthropic','xml']){
    const rules=buildToolsSystemPrompt([start,check],{protocol});
    assert.match(rules,/fixture_commit[^\n]*fixture_check/);
    assert.match(rules,/ordered batch/);
    assert.doesNotMatch(buildToolsSystemPrompt([start],{protocol}),/fixture_check/);
    assert.doesNotMatch(buildToolsSystemPrompt([check],{protocol}),/fixture_commit/);
  }
  const call=(tool,path)=>({tool,id:randomUUID(),args:{path}});
  const [a,b,c,d]=planBatch([call(check,'one'),call(start,'one'),call(check,'two'),call(check,'./one')],tmpdir());
  assert.ok(!a.after&&!b.after&&!c.after);
  assert.equal(d.after.index,1);
});
