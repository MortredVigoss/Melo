// Host-independent control plane. Inputs are observations from the host,
// never arbitrary model JSON. No I/O, wall clock, credentials or storage.
import { ASK_USER_NAME, mixedQuestion } from './askUser.js';
import { ROUTE_NAME } from './internalRouting.js';
import { TASK_PROGRESS_NAME } from './taskEvaluation.js';
import { CORE_VERSION, SCHEDULE_VERSION } from './turn.js';
const validId = value => typeof value === 'string' && value.trim() && value.length <= 256;
const natural = n => Number.isSafeInteger(n) && n >= 0;
function requireFact(ok) {
  if (!ok) throw Object.assign(new Error('Invalid or stale turn control data.'), {code:'INVALID_SCHEDULE'});
}

// Return the small decision surface alongside the existing reducer result.
// It is recomputed on each transition. Draining a late receipt must never
// create another permit. Capabilities are still rechecked at actual I/O.
export function dispatchView(state) {
  requireFact(state?.version === CORE_VERSION && validId(state.runId) && validId(state.turnId) &&
    natural(state.rounds) && natural(state.limits?.rounds) && Array.isArray(state.pending) &&
    Array.isArray(state.permitted));
  const active = state.status === 'running';
  const allowed = new Set(active && !state.draining ? state.permitted : []);
  return {version:SCHEDULE_VERSION,sequence:state.sequence ?? 0,runId:state.runId,turnId:state.turnId,active,
    left:Math.max(0,state.limits.rounds-state.rounds),rounds:state.rounds,
    awaiting:state.awaitingModel === true, pending:state.pending.length,
    draining:Boolean(state.draining),reason:state.reason || '',
    permits:state.pending.filter(id=>allowed.has(id))};
}

const command = (action,reason='') => ({action,reason});
const booleans = ['cancelled','exhausted','changed','checking','member','standalone',
  'ask','route','parallelRoutes','progress','rejected','repair','continueReview','memberBlocked'];

// One pure decision per phase, with no side effects during replay. The
// host does not send the conversation, tool arguments or tokens here.
export function dispatchPlan(view,facts) {
  requireFact(view?.version === SCHEDULE_VERSION && validId(view.runId) && validId(view.turnId) &&
    natural(view.sequence) && natural(view.left) && natural(view.pending) && natural(view.rounds) &&
    ['active','draining','awaiting'].every(k=>typeof view[k]==='boolean') &&
    facts && typeof facts==='object' && booleans.every(k=>!(k in facts)||typeof facts[k]==='boolean'));
  const {version,sequence,runId,turnId}=view;
  return {version,sequence,runId,turnId,stage:facts.stage,...select(view,facts)};
}
function select(view,facts) {
  if (facts.cancelled) return command('stop','CANCELLED');
  if (!view.active) return command(facts.member && !facts.standalone ? 'handoff':'stop',view.reason);
  if (view.pending || view.draining) return command('collect','PENDING_EFFECT');
  switch(facts.stage) {
    case 'round': {
      if (view.awaiting) return command('wait','PENDING_MODEL');
      if (facts.memberLimit!=null) requireFact(natural(facts.memberLimit));
      const memberLimit = facts.memberLimit!=null && view.rounds>=facts.memberLimit;
      if (facts.member && !facts.standalone && (facts.memberBlocked || memberLimit || !view.left || facts.exhausted))
        return command('handoff',facts.exhausted?'BUDGET_EXHAUSTED':'ROUND_LIMIT');
      if (facts.exhausted) return command('deliver','BUDGET_EXHAUSTED');
      if (facts.checking) return command('review');
      return view.left ? command('request') : command('deliver','ROUND_LIMIT');
    }
    case 'reply': {
      if (!view.awaiting) return command('stop','UNEXPECTED_REPLY');
      if (facts.changed) return command('supersede');
      if (facts.checking) return command('verdict');
      const calls=facts.names;
      requireFact(Array.isArray(calls) && calls.every(name=>typeof name==='string'));
      if (!calls.length) return command(facts.member && !facts.standalone?'handoff':'candidate');
      if (mixedQuestion(calls)) return command('refuseBatch','QUESTION_MIXED');
      if (!facts.member && !facts.rejected) {
        if (calls.length===1 && facts.progress && calls[0]===TASK_PROGRESS_NAME) return command('progress');
        if (calls.length===1 && facts.ask && calls[0]===ASK_USER_NAME) return command('ask');
        if (facts.route && (calls.length===1 || facts.parallelRoutes) && calls.every(name=>name===ROUTE_NAME))
          return command('delegate');
      }
      return command('tools');
    }
    case 'candidate':
      if (facts.changed) return command('supersede');
      if (facts.checking) return command('review');
      return command(facts.repair?'repair':'complete');
    case 'verdict':
      if (facts.changed) return command('supersede');
      return command(facts.continueReview?'repair':'complete');
    default: requireFact(false);
  }
}

// A versioned cursor can only carry accounting, effect evidence and
// deduplication. New permissions, run identity, model state and deadlines
// always come from a fresh admission, even when reading old untagged data.
const counters=['rounds','errors','stagnant'];
const flags=['reportIssued','repairing'];
const lists=['failures','progressKeys','successfulTools','successfulEffects','uncertainEffects','callIds','phoneTasks'];
function portable(state) {
  const result={};
  for(const key of counters) if(key in state) { requireFact(natural(state[key])); result[key]=state[key]; }
  for(const key of flags) if(key in state) { requireFact(typeof state[key]==='boolean');result[key]=state[key]; }
  for(const key of lists) if(key in state) {
    const rows=state[key];
    requireFact(Array.isArray(rows) && rows.every(row=>key==='failures' ?
      Array.isArray(row) && row.length===2 && typeof row[0]==='string' &&
      natural(row[1]?.count) && row[1].count>0 && typeof row[1].name==='string' &&
      typeof row[1].errorClass==='string' : typeof row==='string'));
    result[key]=rows.slice();
  }
  return result;
}
export function dispatchCheckpoint(state, journal) {
  const view=dispatchView(state);
  // Only a host with a write-ahead journal may save mid-batch. It marks
  // each external change before I/O and settles it before clearing that mark.
  // Unsent proposals are discarded on restart. No permit is serialized.
  if (journal === undefined) requireFact(view.active && !view.pending && !view.draining);
  else requireFact(journal && typeof journal.inFlight === 'boolean');
  return {scheduleVersion:SCHEDULE_VERSION, coreVersion:state.version, ...portable(state),
    boundary:{runId:view.runId,turnId:view.turnId,sequence:view.sequence,round:view.rounds,pending:view.pending,
      settled:state.callIds.length-view.pending, inFlight:!!journal?.inFlight,
      closed:!view.active || view.draining}};
}
export function restoreDispatch(state,saved) {
  const view=dispatchView(state);
  requireFact(view.active && !view.awaiting && !view.pending && !view.rounds && !state.callIds?.length &&
    saved && typeof saved==='object' && !Array.isArray(saved) &&
    (!Object.hasOwn(saved,'scheduleVersion') || saved.scheduleVersion===SCHEDULE_VERSION));
  if ('coreVersion' in saved) requireFact(saved.coreVersion === CORE_VERSION);
  if ('boundary' in saved || 'scheduleVersion' in saved) {
    const b=saved.boundary;
    requireFact(b && b.inFlight===false && b.closed===false && validId(b.runId) && validId(b.turnId) &&
      natural(b.sequence) && natural(b.pending) && natural(b.settled) && b.round===saved.rounds &&
      b.settled + b.pending === saved.callIds?.length);
  }
  const prior=portable(saved);
  const restored={...state,...prior,sequence:Math.max(view.sequence,saved.boundary?.sequence ?? 0)+1};
  requireFact(natural(restored.sequence));
  for(const key of ['successfulEffects','uncertainEffects','callIds','phoneTasks','successfulTools'])
    restored[key]=[...new Set([...(state[key]||[]),...(prior[key]||[])])];
  return {state:restored,control:dispatchView(restored)};
}
