// Host-independent control plane. Inputs are observations from the host,
// never arbitrary model JSON. No I/O, wall clock, credentials or storage.
import { ASK_USER_NAME } from './askUser.js';
import { ROUTE_NAME } from './internalRouting.js';
import { TASK_PROGRESS_NAME } from './taskEvaluation.js';
import { CORE_VERSION } from './turn.js';

export const SCHEDULE_VERSION = 1;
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
  return {version:SCHEDULE_VERSION,runId:state.runId,turnId:state.turnId,active,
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
    natural(view.left) && natural(view.pending) && natural(view.rounds) &&
    ['active','draining','awaiting'].every(k=>typeof view[k]==='boolean') &&
    facts && typeof facts==='object' && booleans.every(k=>!(k in facts)||typeof facts[k]==='boolean'));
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
      if (calls.length>1 && calls.includes(ASK_USER_NAME)) return command('refuseBatch','QUESTION_MIXED');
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
      row && typeof row==='object' && !Array.isArray(row) : typeof row==='string'));
    result[key]=rows.slice();
  }
  return result;
}
export function dispatchCheckpoint(state) {
  const view=dispatchView(state);
  requireFact(view.active && !view.pending && !view.draining);
  return {scheduleVersion:SCHEDULE_VERSION,...portable(state)};
}
export function restoreDispatch(state,saved) {
  const view=dispatchView(state);
  requireFact(view.active && !view.awaiting && !view.pending && !view.rounds && !state.callIds?.length &&
    saved && typeof saved==='object' && !Array.isArray(saved) &&
    (!Object.hasOwn(saved,'scheduleVersion') || saved.scheduleVersion===SCHEDULE_VERSION));
  const prior=portable(saved);
  const restored={...state,...prior};
  for(const key of ['successfulEffects','uncertainEffects','callIds','phoneTasks','successfulTools'])
    restored[key]=[...new Set([...(state[key]||[]),...(prior[key]||[])])];
  return {state:restored,control:dispatchView(restored)};
}
