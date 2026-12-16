const text=(v,n=4000)=>typeof v==='string'?v.slice(0,n):'';
const strings=(v,n=8)=>Array.isArray(v)?v.filter(s=>typeof s==='string').slice(0,n).map(s=>s.slice(0,200)):[];
export function normalizeHandoff(raw) {
 if(!raw||typeof raw!=='object')return null;
 return {...(raw.completion?.version===1 ? {completion:{version:1,outcome:text(raw.completion.outcome,32),goalState:text(raw.completion.goalState,32),reason:text(raw.completion.reason,80),summary:text(raw.completion.summary,240),evidenceIds:strings(raw.completion.evidenceIds)}} : {}),subtask:text(raw.subtask,1000),conclusion:text(raw.conclusion),evidence:strings(raw.evidence),changedFiles:strings(raw.changedFiles),unfinished:strings(raw.unfinished),status:['completed','failed','cancelled','budget-exceeded'].includes(raw.status)?raw.status:'failed',review:raw.review==='approve'?'approve':raw.review==='revise'?'revise':null,usage:raw.usage&&typeof raw.usage==='object'?{input:Number.isFinite(raw.usage.input)?raw.usage.input:null,output:Number.isFinite(raw.usage.output)?raw.usage.output:null,unknown:raw.usage.requests===0?1:Number.isInteger(raw.usage.unknown)?raw.usage.unknown:1,estimatedCost:Number.isFinite(raw.usage.estimatedCost)?raw.usage.estimatedCost:null}:null};
}
// Only complete JSON records are structured output. A link or other human
// response beginning with punctuation is still ordinary text.
export function parseHandoffOutput(output) {
 const candidate=typeof output==='string'?output.trim():'';
 const fenced=candidate.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
 try { return JSON.parse(fenced?.[1] ?? candidate); }
 catch { return undefined; }
}
// The shared wire contract describes what a member reported. For example,
// a completed review can request changes and list unfinished work.
function handoffRecord(task,outcome,usage) {
 const parsed=parseHandoffOutput(outcome.output);
 const supplied=parsed ?? {};
 const observed=(outcome.meta?.toolResults || []).filter(r=>r.ok&&r.path&&['file_write','file_edit','file_delete','file_restore','file_move','file_mkdir','xlsx','pdf'].includes(r.toolName)).map(r=>r.path);
 const selfReported=['completed','failed'].includes(supplied.status)?supplied.status:null;
 const incomplete=outcome.meta?.completion && outcome.meta.completion.outcome!=='completed';
 const status=outcome.meta?.aborted?'cancelled':outcome.meta?.budgetExceeded?'budget-exceeded':!outcome.ok||incomplete?'failed':(selfReported || 'completed');
 const handoff=normalizeHandoff({completion:outcome.meta?.completion,subtask:task,conclusion:supplied.conclusion || outcome.output,evidence:supplied.evidence || [],
   changedFiles:[...new Set([...observed,...strings(supplied.changedFiles)])],
   unfinished:incomplete?[outcome.meta.completion.summary || 'Task completion is unverified',...strings(supplied.unfinished)]:supplied.unfinished || (status==='completed'?[]:[outcome.output]),
   review:supplied.review,status,usage});
 return {parsed,handoff};
}

export function createHandoff(task,outcome,usage) {
 return handoffRecord(task,outcome,usage).handoff;
}

// Only execution consumers decide whether the report can satisfy a task.
// The wire fallback for an empty conclusion must never count as an approval.
export function createMemberHandoff(task,outcome,usage) {
 const {parsed,handoff}=handoffRecord(task,outcome,usage);
 const conclusion=typeof parsed==='object'?text(parsed?.conclusion).trim():handoff.conclusion.trim();
 // The bounded wire summary is for display. Never let truncation or a
 // malformed field hide unfinished work from the acceptance decision.
 const pending=parsed?.unfinished;
 const invalidPending=pending===undefined ? handoff.review==='approve' :
   !Array.isArray(pending) || pending.length!==0;
 const unresolved=!conclusion || invalidPending || handoff.unfinished.some(item=>item.trim()) ||
   (parsed?.status!==undefined && parsed.status!=='completed');
 const status=handoff.status==='completed' && unresolved?'failed':handoff.status;
 const review=status!=='completed' && handoff.review==='approve'?null:handoff.review;
 return {...handoff,conclusion,status,review};
}
export const HANDOFF_INSTRUCTION='Return only a JSON handoff with status (completed or failed), conclusion, evidence (sources and observations; distinguish claims from verified checks), changedFiles, unfinished (an array of remaining tasks, empty if complete), and review (approve or revise only when reviewing). Do not approve with unfinished work. Do not claim verification without evidence. Do not write long-term memory.';
