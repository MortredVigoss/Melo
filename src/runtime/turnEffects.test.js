import test from 'node:test';
import assert from 'node:assert/strict';
import { createTurnEffects, reserveTurnEffect, turnRecovery } from './turnEffects.js';
const tool={id:'fixture_write',effect:'write'};
test('a direct call id binds content, but distinct calls may perform distinct operations',()=>{
  const ledger=createTurnEffects();
  const send=(id,value)=>reserveTurnEffect(ledger,tool,{value},'/work',null,id);
  const one=send('one',1);
  assert.equal(send('one',2).result.error,'OPERATION_ID_CONFLICT');
  one.finish({ok:true});
  assert.equal(send('one',2).result.error,'OPERATION_ID_CONFLICT');
  assert.equal(send('two',2).result,undefined);
});
test('a second callback cannot undo the first terminal effect or release a sibling',()=>{
  const ledger=createTurnEffects();
  const claim=reserveTurnEffect(ledger,tool,{value:1},'/ws');
  claim.finish({ok:true});
  claim.finish({ok:false,meta:{executionStarted:false}});
  assert.equal(reserveTurnEffect(ledger,tool,{value:1},'/ws').result?.meta.priorStatus,'successful');
  const other=reserveTurnEffect(ledger,tool,{value:2},'/ws');
  other.finish({ok:false,meta:{executionStarted:true,denied:true}});
  assert.equal(reserveTurnEffect(ledger,tool,{value:2},'/ws').result?.meta.priorStatus,'uncertain');
});
test('turn ledger shares pending, success and uncertainty without blocking read-only work or denied retries',()=>{
 const ledger=createTurnEffects();let calls=0;
 const execute=result=>{const ticket=reserveTurnEffect(ledger,tool,{x:1},'/workspace');if(ticket?.result)return ticket.result;calls++;ticket?.finish(result);return result;};
 execute({ok:true,meta:{executionStarted:true}});ledger.active=true;
 assert.equal(execute({ok:true}).error,'TURN_EFFECT_ALREADY_ATTEMPTED');assert.equal(calls,1,'lead to child replay blocked');
 assert.equal(reserveTurnEffect(ledger,{id:'read',effect:'read'},{},'/workspace'),null);
 const pending=reserveTurnEffect(ledger,tool,{x:2},'/workspace');
 assert.equal(reserveTurnEffect(ledger,tool,{x:2},'/workspace').result.meta.priorStatus,'pending');
 pending.finish({ok:false,meta:{executionStarted:true}});
 assert.equal(reserveTurnEffect(ledger,tool,{x:2},'/workspace').result.meta.priorStatus,'uncertain');
 const denied=reserveTurnEffect(ledger,tool,{x:3},'/workspace');denied.finish({ok:false,meta:{executionStarted:false}});
 assert.equal(reserveTurnEffect(ledger,tool,{x:3},'/workspace').result,undefined);
 assert.equal(reserveTurnEffect(ledger,tool,{x:1},'/other-workspace').result,undefined);
 assert.equal(reserveTurnEffect(createTurnEffects(),tool,{x:1},'/workspace').result,undefined,'no cross-turn state');
});

test('C1: unknown effects repeat for the same actor after they finish, never while pending or for another actor; writes still never repeat',()=>{
 const ledger=createTurnEffects();ledger.active=true;
 const click={id:'mcp:playwright:browser_click'};const lead={id:'lead'},member={id:'member'};
 const run=(tool,args,actor,result={ok:true,meta:{executionStarted:true}})=>{const ticket=reserveTurnEffect(ledger,tool,args,'/ws',actor);if(ticket?.result)return ticket.result;ticket?.finish(result);return result;};
 assert.equal(run(click,{ref:'e12'},member).ok,true);
 assert.equal(run(click,{ref:'e12'},member).ok,true,'the same member may click the same ref again once the first click finished');
 assert.equal(run(click,{ref:'e12'},lead).error,'TURN_EFFECT_ALREADY_ATTEMPTED','another actor cannot replay an unknown effect');
 const pending=reserveTurnEffect(ledger,click,{ref:'e13'},'/ws',member);
 assert.equal(reserveTurnEffect(ledger,click,{ref:'e13'},'/ws',member).result.meta.priorStatus,'pending','an in-flight duplicate is refused even for the same actor');
 pending.finish({ok:false,meta:{executionStarted:true}});
 assert.equal(run(click,{ref:'e13'},member).ok,true,'an uncertain unknown effect may be retried by its own actor');
 const write={id:'file_write',effect:'write'};
 assert.equal(run(write,{path:'a',content:'x'},member).ok,true);
 assert.equal(run(write,{path:'a',content:'x'},member).error,'TURN_EFFECT_ALREADY_ATTEMPTED','a declared write never repeats, same actor or not');
 const bash={id:'bash',effectFor:args=>/^(ls|cat [^\s]+)$/.test(String(args.command||''))?'read':'unknown'};
 assert.equal(reserveTurnEffect(ledger,bash,{command:'ls'},'/ws',lead),null,'a read-only bash form is never ledgered');
 assert.equal(run(bash,{command:'git status --short'},member).ok,true);
 assert.equal(run(bash,{command:'git status --short'},lead).error,'TURN_EFFECT_ALREADY_ATTEMPTED');
});
test('C1: the bash tool classifies only its own served read-only forms as read',async()=>{
 const {readOnlyCommandForm}=await import('../tools/builtins/readOnlyCommand.js');
 const {bashTool}=await import('../tools/builtins/bashTool.js');
 for(const command of ['ls','ls -la','cat notes.txt','cat "my file.txt"'])assert.equal(readOnlyCommandForm(command),true,command);
 for(const command of ['cat ~/.ssh/id_rsa','cat -','ls | head','cat a.txt b.txt','rm -rf x','echo hi > f','',undefined])assert.equal(readOnlyCommandForm(command),false,String(command));
 assert.equal(bashTool.effectFor({command:'ls'}),'read');assert.equal(bashTool.effectFor({command:'npm test'}),'compute');assert.equal(bashTool.effectFor({command:'npm install'}),'unknown');assert.equal(bashTool.effectFor({}),'unknown');
});

test('direct chat reserves interrupted writes even without a member; denied and read calls remain retryable', () => {
  for (const effect of ['unknown', 'write']) {
    const ledger = createTurnEffects(), operation = { id: 'fixture_' + effect, effect };
    const reserve = () => reserveTurnEffect(ledger, operation, { n: 1 }, '/ws');
    const first = reserve();
    assert.equal(reserve().result.meta.priorStatus, 'pending');
    first.finish({ ok:false, error:'TIMEOUT', meta:{executionStarted:false} });
    const next = reserve();
    assert.equal(next.result, undefined);
    next.finish({ ok:false, error:'TIMEOUT', meta:{executionStarted:true} });
    assert.equal(reserve().result.meta.priorStatus, 'uncertain');
    assert.equal(reserveTurnEffect(ledger, operation, {n:2}, '/ws').result, undefined);
    assert.equal(reserveTurnEffect(ledger, {id:'fixture_read',effect:'read'}, {}, '/ws'), null);
  }
});

test('declared direct writes keep started and committed receipts until the next user turn', () => {
  for (const ok of [true, false]) {
    const ledger = createTurnEffects();
    const reserve = scope => reserveTurnEffect(scope, tool, { value: 'new' }, '/ws');
    reserve(ledger).finish({ ok, meta: { executionStarted: true } });
    assert.equal(reserve(ledger).result.meta.priorStatus, ok ? 'successful' : 'uncertain');
    assert.equal(reserve(createTurnEffects()).result, undefined);
  }
});

test('an interrupted outcome cannot be masked by an unrelated provider error code', async () => {
  const { createCoreTurn } = await import('./sharedAgentCore.js');
  for (const result of [
    {ok:false, error:'ABORTED', meta:{code:'WRITE_FAILED', aborted:true}},
    {ok:false, code:'WRITE_FAILED', meta:{timedOut:true}},
    {ok:false, code:'WIRE_ERROR', error:'TOOL_TIMEOUT'},
    {ok:false, code:'WIRE_ERROR', meta:{code:'OPERATION_UNCERTAIN'}},
    {ok:false, error:'ECONNRESET',meta:{executionStarted:true}},
    {ok:false, error:'DENIED',meta:{executionStarted:true,denied:true}},
    {ok:false, error:'TOOL_ERROR',meta:{code:'CONNECTOR_OUTCOME_UNKNOWN'}},
  ]) {
    const ledger=createTurnEffects();
    const operation={id:'fixture_op', effect:'unknown'};
    reserveTurnEffect(ledger,operation,{},'/ws').finish(result);
    const second=reserveTurnEffect(ledger,operation,{},'/ws');
    assert.equal(second.result?.error,'TURN_EFFECT_ALREADY_ATTEMPTED');
    const core=createCoreTurn({allowedTools:[operation.id], tools:[operation], clock:()=>1});
    const call={name:operation.id,id:'first',arguments:{}};
    core.update('request'); core.update('calls',{calls:[call]});
    core.results([{call,result}]);
    assert.equal(core.effects.uncertain.length,1);
    core.update('request'); core.update('calls',{calls:[{...call,id:'second'}]});
    assert.equal(core.permits('second'),false);
    assert.equal(core.rejection('second'),'ALREADY_ATTEMPTED');
  }
});

test('a confirmed replacement on the same path permits a direct restoration, never a replay after interruption', async () => {
  const {createCoreTurn}=await import('./sharedAgentCore.js');
  const file={id:'file_write',effect:'write'};
  for (const mode of ['direct','repair','uncertain','other-path','denied']) {
    const ledger=createTurnEffects();
    const core=createCoreTurn({allowedTools:[file.id],tools:[file],clock:()=>1});
    const first={path:'draft.txt',content:'A'};
    const write=(id,args,result)=>{
      const call={id,name:file.id,arguments:args};
      core.update('request'); core.update('calls',{calls:[call]});
      assert.equal(core.permits(id),true);
      const reservation=reserveTurnEffect(ledger,file,args,'/ws');
      assert.equal(reservation.result,undefined);
      reservation.finish(result);
      core.results([{call,result}]);
    };
    write('one',first,{ok:true});
    write('two',{path:mode==='other-path'?'different.txt':first.path,content:'B'},
      mode==='uncertain'?{ok:false,error:'TIMEOUT'}:mode==='denied'?{ok:false,meta:{executionStarted:false}}:{ok:true});
    if (mode === 'repair') { core.update('request'); core.update('feedback',{repair:true}); ledger.active=true; }
    if (mode === 'direct') {
      write('restore',first,{ok:true});
    }
    core.update('request'); core.update('calls',{calls:[{id:'repeat',name:file.id,arguments:first}]});
    assert.equal(core.permits('repeat'),false,mode);
    assert.equal(reserveTurnEffect(ledger,file,first,'/ws').result?.error,'TURN_EFFECT_ALREADY_ATTEMPTED',mode);
  }
});

test('same-turn interrupted receipts contain only safe recovery fields, even across actors',()=>{
  const ledger=createTurnEffects();
  ledger.active=true;
  const operation={id:'fixture_receipt',effect:'unknown'};
  const actor={}, reserve=(owner=actor)=>reserveTurnEffect(ledger,operation,{},'/ws',owner);
  const meta={executionStarted:true,outcome:'uncertain',published:true,operationId:'original-42',
    path:'../sensitive',recoveryPath:'/absolute/private',detail:'private details',credentials:'private token'};
  reserve().finish({ok:false,code:'ACTION_OUTCOME_UNKNOWN',error:'raw private payload',
                    output:'not for a second recipient',meta});
  meta.operationId='mutated';
  for (let n=0;n<2;n++) {
    const result=reserve(actor).result;
    assert.equal(result?.code,'ACTION_OUTCOME_UNKNOWN');
    assert.equal(result.meta.operationId,'original-42');
    assert.equal(result.meta.executionStarted,false);
    assert.equal(result.meta.replayed,true);
    assert.doesNotMatch(JSON.stringify(result),/private|sensitive|mutated|second recipient/);
    result.meta.operationId='mutated';
  }
  const foreign=reserve({}).result;
  assert.equal(foreign.error,'TURN_EFFECT_ALREADY_ATTEMPTED');
  assert.doesNotMatch(JSON.stringify(foreign),/original-42/);
  assert.equal(reserveTurnEffect(ledger,operation,{},'/other',actor).result,undefined);
});

test('core rejection lookup is exact to the authorized turn, actor, arguments and workspace',()=>{
  const context={home:'/home',runId:'run',chatId:'chat',requestId:'request',budget:{},turnEffects:createTurnEffects(),
    turnBinding:{taskId:'task',project:'project',role:'lead'},capabilityScope:{agentId:'main'}};
  const args={item:'a',mode:'full'};
  const pending=reserveTurnEffect(context.turnEffects,tool,args,'/ws',context.budget,undefined,undefined,context);
  const read=(change={},name=tool.id,input=args,workspace='/ws')=>turnRecovery({...context,...change},name,input,workspace);
  assert.equal(read(),null);
  pending.finish({ok:false,code:'ACTION_UNCERTAIN',meta:{outcome:'uncertain',executionStarted:true,
    operationId:'operation-123',path:'notes.txt',recoveryPath:'copy.txt?token=private-token'}});
  const known=read({},tool.id,{mode:'full',item:'a'});
  assert.equal(known.meta.path,'notes.txt');
  assert.doesNotMatch(JSON.stringify(known),/private-token/);
  for(const change of [{home:'/other'},{runId:'other'},{chatId:'other'},{requestId:'other'},{budget:{}},
    {capabilityScope:{agentId:'other'}},...['taskId','project','role'].map(key=>({turnBinding:{...context.turnBinding,[key]:'other'}}))]) {
    assert.equal(read(change),null);
  }
  assert.equal(read({},'another_tool'),null);
  assert.equal(read({},tool.id,{...args,item:'b'}),null);
  assert.equal(read({},tool.id,args,'/different'),null);
  assert.equal(context.turnEffects.entries.size,1);
});
