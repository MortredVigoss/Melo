import { mismatch } from './harness.js';
import { budgetCases, validSchedule } from './fixtures.js';

// Deliberately independent of TURN_LIMITS: dropping a current restriction in
// production must fail the oracle, not silently shrink its input space.
const limits = ['toolsForbidden','localToolsForbidden','fetchForbidden','searchForbidden',
  'networkUnconfirmed','mediaUnconfirmed','contextOnly','deny_writeFiles','imageAnalysisOnly'];

export function checkPermissions(merge) {
  const masks = Array.from({ length: 2 ** limits.length }, (_, bits) =>
    Object.fromEntries(limits.map((name, bit) => [name, !!(bits & 1 << bit)])));
  let failed = 0, first;
  for (const before of masks) for (const change of masks) {
    const blocked = k => before[k] || change[k];
    const offline = blocked('toolsForbidden') || blocked('contextOnly') || blocked('fetchForbidden');
    const expected = k => blocked(k) || (offline && (k === 'fetchForbidden' || k === 'searchForbidden'));
    const result = merge(before, change);
    const field = limits.find(k => result[k] !== expected(k));
    if (field) {
      failed++;
      first ??= { rule:'exact-permissions', before, change, field, expected:expected(field), actual:result[field] };
    }
  }
  return { checked:masks.length ** 2, failed, first };
}

export function budgetCheck(evaluate, {quote, actual}) {
  const call = (action, budget, options, usage) => {
    const result = evaluate({version:1,op:'budget',action,now:1000,budget,options,usage});
    if (!result.ok) throw Error('Budget bridge failed at '+action+': '+result.error?.code);
    return result.value;
  };
  return events => {
    let state = call('create', null, {maxInputTokens:1000});
    const claims = new Map(), open = new Set(), paid = new Set();
    const sum = (ids, values) => [...ids].reduce((n, id) => n + values[id], 0);
    for (const step of events) {
      const id = step[0];
      if (step.endsWith('+')) {
        const row = call('admitModel', state, {inputTokens:quote[id],claimId:'test-' + id});
        if (!row.allowed) return {rule:'admission',expected:true,actual:false};
        state = row.budget;
        claims.set(id, row.claim);
        open.add(id);
      } else {
        state = call('settleModel', state, {claim:claims.get(id)}, {inputTokens:actual[id]});
        open.delete(id);
        paid.add(id);
      }
      const error = mismatch('conservation',
        {pending:sum(open,quote),charged:sum(paid,actual),calls:paid.size},
        {pending:state.pendingInput ?? 0,charged:state.used.inputTokens,calls:state.used.providerCalls});
      if (error) return error;
    }
    return null;
  };
}

function transitions(evaluate) {
  const events=['commit','cancel','fail','restart'];
  const terminal=['completed','cancelled','failed','interrupted'];
  for (let n=0;n<4**6;n++) {
    let status='running';
    for (let i=0;i<6;i++) {
      const event = events[(n >> (2*i)) & 3];
      const row=evaluate({version:1,op:'turnLifecycle',action:'transition',status,event});
      const error=mismatch('terminal-stable', [terminal[n&3],i===0?'finish':'ignore'],
        [row.value?.status,row.value?.decision]);
      if (error) return {...error,n,i};
      status=row.value.status;
    }
  }
  return null;
}

export function checkCore(run, core, seed) {
  if (run.selected('permissions')) {
    const {first, ...metrics} = checkPermissions(core.narrowTurnPolicy);
    run.record('permissions', first, 'finite', metrics);
  }
  if (run.selected('lifecycle')) run.record('lifecycle',transitions(core.evaluate),'finite',{planned:4096});
  for (const spec of budgetCases(seed)) {
    const group = spec.id.startsWith('generated') ? 'generated' : 'budget';
    run.trace(spec.id, spec.events, budgetCheck(core.evaluate,spec), validSchedule,
      group + (spec.duplicate ? '-duplicate' : '-normal'));
  }
  if (run.selected('usage.duplicate')) {
    const bill = (action, state) => {
      const r = core.evaluate({version:1,op:'usageBudget',action,state,connection:'test',
        id:'one',now:1000,status:'completed',quantities:{input:60}});
      if (!r.ok) throw Error('Usage bridge failed at '+action);
      return r.value;
    };
    const paid = bill('settle',bill('reserve'));
    run.record('usage.duplicate',mismatch('unchanged-ledger',paid,bill('settle',paid)),'usage');
  }
}
