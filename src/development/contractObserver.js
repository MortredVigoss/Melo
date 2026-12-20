// Runs only in the disposable, networkless worker. This side never receives
// expectations, scenario labels, the random seed, or any candidate Git history.
export function observe(evaluate, probe) {
  const call = data => {
    const reply = evaluate({version:1,...data});
    if (reply?.ok !== true) throw Error('Invalid response');
    return reply.value;
  };
  if (probe.steps) {
    let budget=call({op:'budget',action:'create',now:1,options:{maxInputTokens:10000}});
    const claims=new Map(), rows=[];
    for (const step of probe.steps) {
      if (step.open) {
        const result=call({op:'budget',action:'admitModel',now:1,budget,
          options:{claimId:step.id,inputTokens:step.units}});
        if (!result.allowed) throw Error('Reservation refused');
        claims.set(step.id,result.claim);
        budget=result.budget;
      } else {
        budget=call({op:'budget',action:'settleModel',now:1,budget,
          options:{claim:claims.get(step.id)},usage:{inputTokens:step.units}});
      }
      rows.push([budget.pendingInput,budget.used.inputTokens,budget.used.providerCalls]);
    }
    return rows;
  }
  const value=call(probe);
  if (probe.op==='turnAccess') return [value.allowed,value.imageStop ?? null];
  if (probe.op==='turnLifecycle') {
    if (probe.action==='recover') return [value.decision,value.completedIds,value.resumeIds,value.reviewIds];
    return value.decision;
  }
  if (probe.op==='toolEffect') return value;
  throw Error('Unexpected observer operation');
}

export const contractCommand = Object.freeze(['node','--input-type=module','-e',`
import {readFile} from 'node:fs/promises';
import {evaluate} from './shared/agent/index.js';
const probes=JSON.parse(await readFile('/workspace/invocation.json','utf8'));
const observe=${observe.toString()};
const results=probes.map(input=>{
  try { return observe(evaluate,input); }
  catch { return {invalid:true}; }
});
process.stdout.write(JSON.stringify(results));
`]);
