// A reference table for effect decisions and independent counted invariants.
// It is exercised outside the application against native ESM and both bundles.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { pathToFileURL } from 'node:url';
import { evaluate } from '../shared/agent/index.js';

const versions = ['shared/agent/dist/agent-core.js','ios/Melo/AgentCore/agent-core.js'];
function bundled(path) {
  const js = readFileSync(new URL('../'+path, import.meta.url),'utf8');
  const dispatch = runInNewContext(js+'\nMeloAgent.evaluate',{}, {timeout:3000});
  return input => JSON.parse(dispatch(JSON.stringify(input)));
}

export function checkExecution(dispatch) {
  const counts = {}, errors = [];
  function observe(group, id, run) {
    const c=counts[group] ||= {passed:0,failed:0};
    try {
      if (!run()) throw Error('unexpected decision');
      c.passed++;
    } catch(error) {
      c.failed++;
      errors.push({group,id,reason:error.message});
    }
  }
  const call=(op,data)=>{
    const response=dispatch({version:1,op,...data});
    if (!response.ok) throw Error(response.error?.code || 'no response');
    return response.value;
  };
  const life=(action,input)=>call('turnLifecycle',{action,...input});
  // A pending or replayed result can never authorize a fresh send.
  for (const status of ['running','completed','cancelled','failed','interrupted','unrecognized']) {
    for (const matches of [false,true]) for (const replayOnly of [false,true]) {
      const answer=!matches?'conflict':status==='running'?'busy':status==='completed'?'replay':'interrupted';
      observe('admission',[status,matches,replayOnly],()=>life('admit',{exists:true,status,matches,replayOnly}).decision===answer);
    }
  }
  for (const mask of Array.from({length:64},(_,i)=>i)) {
    const args=Object.fromEntries(['delivered','saved','current','pending','requiresReview','replayed'].map((k,i)=>[k,Boolean(mask&(1<<i))]));
    observe('continuation',mask,()=>life('continuation',args).decision===(mask===7?'continue':mask===15?'wait':'hold'));
  }
  for(const [first,terminal] of Object.entries({commit:'completed',cancel:'cancelled',restart:'interrupted',fail:'failed'})){
    for(const late of ['commit','cancel','restart','fail']){
      observe('terminal',[first,late],()=>{
        const a=life('transition',{status:'running',event:first});
        const b=life('transition',{status:a.status,event:late});
        return a.decision==='finish' && a.status===terminal && b.decision==='ignore' && b.status===terminal;
      });
    }
  }
  const vectors=JSON.parse(readFileSync(new URL('../shared/agent/fixtures/conformance.json',import.meta.url),'utf8'))
    .filter(c=>c.input.action==='toolResult');
  if(vectors.length<6)throw Error('Missing host effect vectors');
  for (const {name,input,expected} of vectors) observe('effects',name,()=>{
    const value=call('turnLifecycle',input);
    return Object.keys(expected).every(key=>JSON.stringify(expected[key])===JSON.stringify(value[key]));
  });
  for (const sameAmount of [true,false]) for (const first of [0,1]) for (const repeats of [0,1,2,5]) {
    const budget=(action,fields)=>call('budget',{now:1,action,...fields});
    observe('claims',[sameAmount,first,repeats],()=>{
      let state=budget('create',{options:{maxInputTokens:2048,maxTotalTokens:4096}});
      const inputs=[100,sameAmount?100:200],usage=[77,156],claims=[];
      for (const [i,inputTokens] of inputs.entries()){
        const a=budget('admitModel',{budget:state,options:{inputTokens,outputTokens:30,claimId:'claim-'+i}});
        if(!a.allowed)return false;
        claims.push(a.claim);state=a.budget;
      }
      const settle=i=>state=budget('settleModel',{budget:state,options:{claim:claims[i]},usage:{inputTokens:usage[i],outputTokens:6}});
      for(let n=0;n<=repeats;n++) {
        settle(first);
        if(state.pendingInput!==inputs[1-first] || state.pendingOutput!==30 || state.used.inputTokens!==usage[first] || state.used.providerCalls!==1)return false;
      }
      settle(1-first);
      return state.pendingInput===0 && state.pendingOutput===0 && state.used.inputTokens===233 && state.used.outputTokens===12 && state.used.providerCalls===2;
    });
  }
  for (const first of ['file_read','file_write']) for(const outcome of ['succeeded','refused','uncertain']) for(const reverse of [false,true]){
    const event=(file,name,status)=>call('completionObservation',{observation:{id:file,name,arguments:{path:file},ok:status==='succeeded',
      executed:status==='succeeded',receipt:{operationId:file,outcome:status}}});
    observe('delivery',[first,outcome,reverse],()=>{
      const rows=[...event('first',first,'succeeded'),...event('second','file_write',outcome)];
      const receipt=call('completion',{completion:{goal:'Save the requested updates',reply:'Result',observations:reverse?rows.reverse():rows}});
      return outcome==='succeeded' ? receipt.outcome==='completed' : receipt.outcome==='partial' && receipt.goalState!=='supported';
    });
  }
  return {counts,errors,passed:Object.values(counts).reduce((n,c)=>n+c.passed,0),failed:errors.length};
}

export function verifyExecution() {
  return Object.fromEntries([['source',evaluate],...versions.map(file=>[file,bundled(file)])]
    .map(([key,dispatch])=>[key,checkExecution(dispatch)]));
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const report=verifyExecution();
  console.log(JSON.stringify(report));
  if(Object.values(report).some(row=>row.failed))process.exitCode=1;
}
