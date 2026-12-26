import test from 'node:test';
import assert from 'node:assert/strict';
import {lstatSync} from 'node:fs';
import {mkdtemp,writeFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequestContext} from '../runtime/requestContext.js';
import {runWithRequestContext} from '../runtime/requestScope.js';
import {capabilityScopeForProfile} from '../domain/agent/capabilityScope.js';
import {withTaskResults,taskResultsFor,taskHandoff,attachTaskRefs,RESULT_TOOL} from './taskResults.js';
import {runInternalMembers} from '../services/chat/execution/internalMembers.js';
import {runSubAgent} from './subAgent.js';
import {runAgentTeam} from './team.js';
import {registerTool,unregisterTool} from '../tools/registryCore.js';
import {calculatorTool} from '../tools/builtins/calculatorTool.js';
import {fileStamp,fileVersion} from '../safety/fileTransaction.js';

const caps={readFiles:true,network:true,delegate:true};
const scope=(id,capabilities=caps)=>capabilityScopeForProfile({id,capabilities});
const config={authMode:'unset',model:'fixture',toolCalling:'legacy'};
async function setup(t,work) {
 const home=await realpath(await mkdtemp(join(tmpdir(),'melo-work-')));
 t.after(()=>rm(home,{recursive:true,force:true}));
 const ctx={...createRequestContext({home,chatId:'thread'}),capabilityScope:scope('main'),requestToolPolicy:{},turnBinding:{project:'project',taskId:'task'}};
 let now=100; const controller=new AbortController();
 return runWithRequestContext(ctx,()=>withTaskResults({context:ctx,workspacePath:home,signal:controller.signal,clock:()=>now},
   ()=>work({ctx,view:taskResultsFor(),controller,advance:ms=>{now+=ms;}})));
}
const webpage=(output='observed value')=>({call:{name:'fetch_url',id:'fetch-1',arguments:{url:'https://example.test/doc?token=do-not-show'}},
 result:{ok:true,output,meta:{executionStarted:true,reading:'extracted'}}});
const read=async(tool,args={})=>JSON.parse((await tool.run(args)).output);

test('bounded list and fragment reuse a single observation, report dependencies expire with the source',async t=>setup(t,async({ctx,view,advance})=>{
 assert.equal(view.tool.available(),false);
 view.collect([webpage(),webpage()]);
 const list=await read(view.tool);
 assert.equal(list.items.length,1);
 const {id,source,version}=list.items[0];
 assert.equal(source,'https://example.test/doc');
 assert.match(version,/^[a-f0-9]{64}$/);
 assert.doesNotMatch(JSON.stringify(list),/observed value|do-not-show/);
 const next=taskResultsFor({allowedToolIds:['fetch_url']});
 const section=await read(next.tool,{id,offset:2,limit:4});
 assert.equal(section.text,'serv');assert.equal(section.next,6);
 const [report]=next.report('conclusion');
 assert.deepEqual((await read(view.tool,{id:report})).dependsOn,[id]);
 for(const args of [{id:'unknown'},{id:'../f'},{id,offset:-1},{id,limit:4000},{id,version},{id,owner:'fake'}])assert.equal((await next.tool.run(args)).ok,false);
 view.collect([webpage('fresh')]);
 assert.equal((await next.tool.run({id:report})).ok,false);
 assert.equal((await next.tool.run({id})).ok,false);
 assert.equal((await read(next.tool)).items.length,1);
 advance(301000);
 assert.equal(next.tool.available(),false);
}));
test('failure, denied, expired, foreign and cancelled reads disclose no metadata, excerpts or derived conclusions',async t=>{
 let tool;
 await setup(t,async({ctx,view,controller})=>{
  tool=view.tool;
  view.collect([ {...webpage(),result:{ok:false}}, {...webpage(),result:{ok:true,output:'untrusted',meta:{executionStarted:false}}} ]);
  assert.equal(tool.available(),false);
  view.collect([webpage()]);
  const refs=view.report('private summary'), [id]=refs;
  assert.ok(id);
  const handoff=attachTaskRefs({conclusion:'private summary'},refs);
  assert.equal(taskHandoff(handoff,view).results[0],id);
  const noNetwork=taskResultsFor({caller:{...ctx,capabilityScope:scope('worker',{readFiles:true})}});
  assert.deepEqual(taskHandoff(handoff,noNetwork),{status:'unavailable'});
  assert.equal(noNetwork.tool.available(),false);
  assert.equal(taskResultsFor({allowedToolIds:['file_read']}).tool.available(),false);
  for (const other of [{requestId:'other'},{runId:'other'},{home:'other'},{chatId:'other'},{turnBinding:{project:'other'}}]){
    await runWithRequestContext({...ctx,...other},async()=>{
      assert.equal(taskResultsFor(),null);
      assert.equal((await tool.run({id})).ok,false);
    });
  }
  ctx.requestToolPolicy.fetchForbidden=true;
  assert.equal((await tool.run({id})).ok,false);
  assert.deepEqual((await read(tool)).items,[]);
  ctx.requestToolPolicy.fetchForbidden=false;
  controller.abort();
  assert.equal(tool.available(),false);
 });
 assert.equal(tool.available(),false);
});
test('a changed file invalidates a member conclusion, even for a same-length replacement',async t=>setup(t,async({ctx,view})=>{
 const path=join(ctx.home,'sample.txt');
 await writeFile(path,'original');
 const stat=lstatSync(path,{bigint:true});
 const file={call:{name:'file_read',arguments:{path:'sample.txt'}},result:{ok:true,output:'1\toriginal',
    meta:{path,fileStamp:fileStamp(stat),fileVersion:fileVersion(path,stat,Buffer.from('original'))}}};
 view.collect([file]);const [ref]=view.report('summary');
 assert.equal((await read(view.tool,{id:ref})).text,'summary');
 await writeFile(path,'replaced');
 assert.equal((await view.tool.run({id:ref})).ok,false);
 view.collect([file]);
 assert.equal(view.tool.available(),false);
}));
test('real member loop and permission executor hand off reusable references without repeating a tool',async t=>setup(t,async({ctx,view})=>{
 let calls=0,turns=0;
 registerTool({...calculatorTool,run:async()=>{calls++;return {ok:true,output:'isolated calculation 42'};}});
 t.after(()=>unregisterTool('calculator'));
 const job={role:'calculate',callId:'start',id:'role-1',index:1,task:'Evaluate the expression',tools:['calculator'],roundLimit:4};
 const replyFn=async()=>++turns===1?'<tool_call>{"id":"calc1","name":"calculator","arguments":{"action":"math","expression":"6*7"}}</tool_call>':'Result is 42.';
 const [outcome]=await runInternalMembers({jobs:[job],goal:'Compute',config,chatId:ctx.chatId,replyFn});
 const handoff=JSON.parse(outcome.handoff);
 assert.equal(calls,1,JSON.stringify(handoff));
 const ref=handoff.results?.[0];
 assert.ok(ref,JSON.stringify(handoff));
 assert.equal((await read(view.tool,{id:ref})).text,'Result is 42.');
 let second=0;
 const result=await runSubAgent({task:'Read the earlier result',chatId:ctx.chatId,config,allowedToolIds:['calculator'],
    replyFn:async options=>{
      if(!second++)return '<tool_call>'+JSON.stringify({name:RESULT_TOOL,id:'read1',arguments:{id:ref}})+'</tool_call>';
      assert.match(JSON.stringify(options.messages),/Result is 42/);
      return '42';
    }});
 assert.equal(result.output,'42');assert.equal(calls,1);
}));
test('team prior results carry authorized IDs only to a teammate allowed to read the original source',async t=>setup(t,async({ctx})=>{
 const profile=(id,capabilities)=>({id,name:id,model:'fixture',capabilities});
 const peers={maker:profile('maker',caps),reader:profile('reader',caps),blocked:profile('blocked',{network:false})};
 const seen=[];
 await runAgentTeam({plan:{members:Object.keys(peers)},config,task:'Compare findings',agentProfiles:peers,chatId:ctx.chatId,capabilities:caps,
   allowedToolIds:['fetch_url'],run:async options=>{
    seen.push(options.instructions);
    const output=options.roleId==='maker'?'private summary':'done';
    if(options.roleId!=='maker')return {ok:true,output};
    const v=taskResultsFor();
    v.collect([webpage()]);
    return attachTaskRefs({ok:true,output},v.report(output));
   }});
 assert.match(seen[1],/private summary/);assert.match(seen[1],/r_[a-f0-9]{24}/);
 assert.doesNotMatch(seen[2],/private summary|r_[a-f0-9]{24}/);
}));

test('main chat graph only advertises results after an observation and reads through its real tool dispatcher',async t=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'melo-results-graph-')));
 const {waitForLoopTraceWrites}=await import('../runtime/loopTrace.js');
 const {drainPostTurnTasks}=await import('../runtime/postTurnTasks.js');
 t.after(async()=>{await drainPostTurnTasks(home);await waitForLoopTraceWrites(home);await rm(home,{recursive:true,force:true});});
 const {runChatAgentExecutionGraph}=await import('../services/chat/chatExecutionRunner.js');
 let calls=0,round=0;
 registerTool({...calculatorTool,run:async()=>{calls++;return {ok:true,output:'value is 934'};}});
 t.after(()=>unregisterTool('calculator'));
 const content='Compute 930+4 with the calculator.';
 const chat={id:'thread',mode:'chat',agentId:'main',projectId:null,messages:[{role:'user',content}],sessionMemory:[]};
 const ctx={...createRequestContext({home,chatId:chat.id,env:{MELO_MEMORY_RUNTIME:'0',MELO_DREAMING_ENABLED:'0'}}),capabilityScope:scope('main')};
 const state={projects:[],chats:[chat],tasks:[],approvals:[],artifacts:[],commandRuns:[],externalConnectors:[],
  agentProfiles:{main:{id:'main',name:'main',model:'fixture',capabilities:caps,tools:['local-files'],skills:[],channels:{}}},
  projectAgentOverrides:{},settings:{selectedChatId:chat.id,selectedAgentId:'main',activeMode:'chat',promptHistory:[]}};
 const result=await runChatAgentExecutionGraph({context:ctx,config:{...config,replyLanguage:'en'},state,chat,
  workspace:{rootPath:home,exists:true,entries:[],filePaths:[]},skills:[],connectors:[],agentId:'main',latestUserMessage:content,
  _dependencies:{getEmbedding:async()=>null,createReply:async options=>{
    round++;
    if(round===1){
      assert.doesNotMatch(JSON.stringify([options.systemPrompt,options.messages]),/read_task_result/);
      return '<tool_call>{"id":"calc1","name":"calculator","arguments":{"action":"math","expression":"930+4"}}</tool_call>';
    }
    if(round===2){
      assert.ok(JSON.stringify([options.systemPrompt,options.messages]).includes(RESULT_TOOL),'offer the reader only with evidence');
      return '<tool_call>{"id":"list1","name":"read_task_result","arguments":{}}</tool_call>';
    }
    const messages=JSON.stringify(options.messages);
    if(round===3) {
      const found=messages.match(/r_[a-f0-9]{24}/);
      assert.ok(found,messages.slice(-420));
      return '<tool_call>'+JSON.stringify({name:RESULT_TOOL,id:'read1',arguments:{id:found[0],limit:5}})+'</tool_call>';
    }
    assert.match(messages,/next.{1,6}5/);
    return '934';
  }}});
 assert.equal(round,4);assert.equal(calls,1);
 assert.equal(result.normalizedReply.content,'934');
});

test('downstream handoffs inherit dependencies even if no further tool ran',async t=>setup(t,async({ctx,view})=>{
  view.collect([webpage()]);
  const refs=view.report('first answer');
  const other=taskResultsFor();
  assert.equal(other.inherit(refs),true);
  const [summary]=other.report('derived answer');
  assert.deepEqual((await read(view.tool,{id:summary})).dependsOn,refs);
  const limited=taskResultsFor({allowedToolIds:['calculator']});
  assert.equal(limited.inherit([summary]),false);
  let calls=0;
  const result=await runSubAgent({task:'Finish reading',config,chatId:ctx.chatId,allowedToolIds:['calculator'],taskParents:refs,
    replyFn:async()=>{calls++;return 'must not run';}});
  assert.equal(result.error,'RESULT_UNAVAILABLE');assert.equal(calls,0);
  view.collect([webpage('changed')]);
  assert.equal((await other.tool.run({id:summary})).ok,false);
}));

test('a live chat rechecks the selected profile and the original project before returning even a list',async t=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'melo-live-results-')));
 const {updateStateAtomically}=await import('../state/stateStore.js');
 const {waitForLoopTraceWrites}=await import('../runtime/loopTrace.js');
 t.after(async()=>{await waitForLoopTraceWrites(home);await rm(home,{recursive:true,force:true});});
 const ctx={...createRequestContext({home,chatId:'thread'}),capabilityScope:scope('main'),
   turnBinding:{project:null,workspace:{kind:'chat',id:'thread',workspacePath:null}}};
 await runWithRequestContext(ctx,async()=>{
   const change=network=>updateStateAtomically(state=>{
     state.chats=[{id:'thread',title:'test',messages:[],mode:'chat',agentId:'main'}];
     state.agentProfiles.main.capabilities={...caps,network};return state;
   },{home});
   await change(true);
   await withTaskResults({context:ctx},async()=>{
     const view=taskResultsFor();view.collect([webpage()]);
     const listed=await read(view.tool);
     assert.equal(listed.items.length,1);
     await change(false);
     assert.equal((await view.tool.run({id:listed.items[0].id})).ok,false);
     assert.deepEqual((await read(view.tool)).items,[]);
   });
 });
});
