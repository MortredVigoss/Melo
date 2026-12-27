// Observe the current checkout. No expected result, random seed, issue,
// repository, worker command or code editing capability enters this function.
export function observe({evaluate, requestAllowsTool, parseInterpretation, amendmentLimits, imageBatchChange}, probe) {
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
  if (probe.op==='turnAccess') {
    // The current turn does not infer permissions from keywords. Use its
    // checked interpretation and live tool policy, not the retired bridge op.
    let policy = probe.policy || {}, stop = null;
    if (probe.amendment) {
      const {text, reading} = probe.amendment;
      const parsed = parseInterpretation(JSON.stringify(reading), {text});
      if (!parsed.ok) throw Error('Malformed regression reading');
      policy = amendmentLimits({...parsed,modes:{authorization:'model',restrictions:'model'}});
      const change = imageBatchChange(parsed.value, probe.plan.grouping);
      if (!requestAllowsTool('image_generation',policy)) stop='IMAGE_PERMISSION_REVOKED';
      else if (change === 'changed') stop='IMAGE_PLAN_CHANGED';
      else if (change) stop=change;
    }
    return [probe.tools.filter(tool=>requestAllowsTool(tool,policy) && !(stop && tool==='image_generation')),stop];
  }
  const value=call(probe);
  if (probe.op==='turnLifecycle') {
    if (probe.action==='recover') return [value.decision,value.completedIds,value.resumeIds,value.reviewIds];
    return value.decision;
  }
  if (probe.op==='toolEffect') return value;
  throw Error('Unexpected observer operation');
}
