import assert from 'node:assert/strict';
import test from 'node:test';
import {createTurnAccess} from './turnAccess.js';
import {runWithRequestContext} from './requestScope.js';
import {sendModelRequest} from './providerDispatch.js';
import {createTurnMaterials} from './turnMaterials.js';
import {denialKey} from '../../shared/agent/retrieval/toolNeeds.js';

test('transports with or without tools check material restrictions after credentials settle',async()=>{
  for(const tools of [[],[{type:'function',name:'file_read'}]]) for(const revoked of [true,false]){
    const access=createTurnAccess(), policy=access.bind(), materials=createTurnMaterials(policy);
    const context={requestToolPolicy:policy,turnMaterials:materials};
    materials.retain('readFiles','protected');
    let calls=0;
    const request=()=>runWithRequestContext(context,()=>sendModelRequest(()=>++calls,'fixture',{},
      {tools,input:'held material'}, {}, 'fixture',async()=>{if(revoked)access.restrict({[denialKey('readFiles')]:true})}));
    if(revoked)await assert.rejects(request,{code:'MATERIAL_SCOPE_CHANGED'});
    else await request();
    assert.equal(calls,revoked?0:1);
  }
});
test('a nested request cannot widen a source and an empty source does not overblock',async()=>{
  for (const source of ['knowledgeMemory','readFiles','runCommands']) {
    const owner=createTurnAccess(), policy=owner.bind();
    const materials=createTurnMaterials(policy);
    materials.retain(source,'');
    owner.restrict({contextOnly:true});
    assert.equal(materials.allows(source),false);
    assert.doesNotThrow(()=>materials.check({}));
    assert.throws(()=>materials.retain(source,'content'),{code:'MATERIAL_SCOPE_CHANGED'});
  }
});

test('a pending amendment can withdraw an earlier result on a text-only follow-up',async()=>{
  const owner=createTurnAccess(), policy=owner.bind(), turnMaterials=createTurnMaterials(policy);
  turnMaterials.observe('file_read');
  let release,calls=0;
  const waiting=new Promise(done=>{release=done});
  owner.trackReading(waiting.then(()=>owner.restrict({[denialKey('readFiles')]:true})));
  const attempt={};
  const pending=runWithRequestContext({turnMaterials,requestToolPolicy:policy},
    ()=>sendModelRequest(()=>++calls,'fixture',{}, {messages:[]},attempt));
  await Promise.resolve();
  assert.equal(calls,0);
  release();
  await assert.rejects(pending,{code:'MATERIAL_SCOPE_CHANGED'});
  assert.equal(calls,0);
  assert.equal(attempt.id,undefined);
});

// The same ID can be local in one host configuration and remote in another.
// The tool result and model-provided arguments cannot grant locality.
test('the receipt uses the admitted declaration, not an ID guess or tool output',async()=>{
  const {createCoreTurn}=await import('./sharedAgentCore.js');
  const id='mcp:fixture:transform';
  for (const [config,expected] of [
    [{localOnly:true},true], [{},false], [{localOnly:false},false],
    [{localOnly:true,capability:'network'},false],
    [{localOnly:true,capability:args=>args.remote?'network':'readFiles'},false],
  ]) {
    const owner=createTurnAccess(), policy=owner.bind(), turnMaterials=createTurnMaterials(policy);
    const declaration={id,...config};
    const call={id:'operation',name:id,arguments:{localOnly:true,remote:true}};
    let dispatched=0;
    await runWithRequestContext({requestToolPolicy:policy,turnMaterials},async()=>{
      const turn=createCoreTurn({goal:'Transform',allowedTools:[id],tools:[declaration],clock:()=>0});
      turn.update('request');
      turn.update('calls',{calls:[call]});
      assert.equal(turn.permits(call.id),true);
      turn.results([{call,result:{ok:true,output:'result',meta:{localOnly:true}}}]);
      declaration.localOnly=!expected;
      const send=()=>sendModelRequest(()=>++dispatched,'fixture',{}, {input:'material'}, {}, 'fixture',
        async()=>owner.restrict({fetchForbidden:true}));
      if(expected)await send();
      else await assert.rejects(send,{code:'MATERIAL_SCOPE_CHANGED'});
      assert.equal(dispatched,Number(expected));
      owner.restrict({toolsForbidden:true});
      assert.throws(()=>turnMaterials.check({}),{code:'MATERIAL_SCOPE_CHANGED'});
    });
  }
});
