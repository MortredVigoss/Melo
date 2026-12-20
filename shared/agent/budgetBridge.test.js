import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from './index.js';
import { createRunBudget, narrowBudget, recordUsage, budgetExhausted, remainingMs, requestTimeoutMs } from '../../src/runtime/runBudget.js';

const json = value => JSON.parse(JSON.stringify(value));
function op(action, fields = {}) {
  const reply = evaluate({ version: 1, op: 'budget', action, now: 1000, ...fields });
  assert.equal(reply.ok, true, reply.error?.message);
  return json(reply.value);
}

test('native JSON budget operations preserve Node ancestry, accounting, exhaustion and timeout', () => {
  let now = 1000;
  const parent = createRunBudget({ now: () => now, overrides: { deadlineMs: 1000, maxInputTokens: 100, maxToolCalls: 3 } });
  assert.deepEqual(op('create', { options: { deadlineMs: 1000, maxInputTokens: 100, maxToolCalls: 3 } }), json(parent));
  const child = narrowBudget(parent, { maxToolCalls: 2, deadlineMs: 900 });
  assert.deepEqual(op('narrow', { budget: json(parent), options: { maxToolCalls: 2, deadlineMs: 900 } }), json(child));
  const before = json(child), usage = { inputTokens: 30, toolCalls: 1, providerCalls: 1 };
  recordUsage(child, usage);
  assert.deepEqual(op('record', { budget: before, usage }), json(child));
  assert.deepEqual(before.used, { inputTokens: 0, toolCalls: 0, providerCalls: 0 }, 'bridge input remains unchanged');
  assert.equal(op('remaining', { budget: json(child) }), remainingMs(child));
  assert.equal(op('timeout', { budget: json(child), options: { cap: 500 } }), requestTimeoutMs(child, { cap: 500 }));
  assert.equal(op('exhausted', { budget: json(child) }), null);
  recordUsage(parent, { inputTokens: 70 });
  assert.deepEqual(op('exhausted', { budget: json(child) }), budgetExhausted(child));
  now = 2500;
  assert.deepEqual(op('exhausted', { budget: json(child), now }), budgetExhausted(child));
});

test('JSON bridge preserves zero remaining child limits and never extends a child', () => {
  const parent = op('create', { options: { maxToolCalls: 1 } });
  const used = op('record', { budget: parent, usage: { toolCalls: 1 } });
  const child = op('narrow', { budget: used, options: { maxToolCalls: 10 } });
  assert.equal(child.maxToolCalls, 0);
  assert.equal(op('exhausted', { budget: child }).reason, 'tool-calls');
  const extended = op('extend', { budget: child, options: { maxToolCalls: 100 } });
  assert.equal(extended.changes.extended, false);
  assert.equal(extended.budget.maxToolCalls, 0);
  assert.equal(evaluate({ version: 1, op: 'budget', action: 'create' }).error.code, 'INVALID_CLOCK');
});

test('effect admission returns a charged parent snapshot or a refusal without charging', () => {
  const parent = op('create', { options: { maxToolCalls: 1 } });
  const child = op('narrow', { budget: parent });
  const granted = op('admitTool', { budget: child });
  assert.equal(granted.allowed, true);
  assert.equal(granted.budget.parent.used.toolCalls, 1);
  const denied = op('admitTool', { budget: granted.budget });
  assert.equal(denied.allowed, false);
  assert.equal(denied.budget.parent.used.toolCalls, 1);
  assert.equal(denied.exhausted.reason, 'tool-calls');
  assert.equal(evaluate({ version: 1, op: 'budget', action: 'admitTool', now: 1000 }).error.code, 'BUDGET_MISSING');
});

test('settlement consumes only the original live claim, including equal-valued concurrent calls', () => {
  const budget = op('create', { options: { maxInputTokens: 500, maxTotalTokens: 600 } });
  const options = { inputTokens: 100, outputTokens: 50 };
  const a = op('admitModel', { budget, options });
  const b = op('admitModel', { budget: a.budget, options });
  const pay = (state, claim, inputTokens = 60) => op('settleModel', {
    budget: state, options: { claim }, usage: { inputTokens, rawInputTokens: 80, outputTokens: 10 },
  });
  const once = pay(b.budget, a.claim);
  assert.deepEqual(pay(once, a.claim), once);
  assert.equal(once.pendingInput, 100);
  assert.equal(once.pendingOutput, 50);
  assert.equal(b.budget.pendingInput, 200);
  assert.notEqual(a.claim.claimId, b.claim.claimId);
  const changed = pay(once, a.claim, 61);
  assert.equal(changed.claimIssue, 'BUDGET_CLAIM_CONFLICT');
  assert.deepEqual(changed.used, once.used);
  assert.equal(changed.pendingInput, 100);
  const both = pay(changed, b.claim);
  assert.equal(both.pendingInput + both.pendingOutput, 0);
  assert.deepEqual(both.used, { inputTokens: 120, outputTokens: 20, rawInputTokens: 160, toolCalls: 0, providerCalls: 2 });
});

test('a child reservation cannot be settled by its ancestor, sibling or a different run', async () => {
  const { admitModel, settleModel } = await import('../../src/runtime/runBudget.js');
  const root = createRunBudget({ now: 7 }), other = createRunBudget({ now: 7 });
  const a = narrowBudget(root), b = narrowBudget(root), remote = narrowBudget(other);
  const start = state => admitModel(state, { inputTokens: 77 }).claim;
  const left = start(a), right = start(b), unrelated = start(remote);
  const pay = (state, claim, inputTokens = 20) => settleModel(state, claim, { inputTokens });
  for (const [state,claim] of [[a,right],[a,unrelated],[a,null],[root,left],[b,{...right,phase:'delivery'}],
    [b,{...right,inputTokens:55}],[b,{...right,claimId:'__proto__'}]]) {
    pay(state,claim);
    assert.equal(root.pendingInput,154);
    assert.equal(root.used.providerCalls,0);
    assert.ok(state.claimIssue);
  }
  pay(a,left,-1);
  assert.equal(a.pendingInput,77);
  pay(b,right); pay(b,right);
  assert.equal(root.pendingInput,77);
  assert.equal(root.used.providerCalls,1);
  pay(a,left);
  assert.equal(root.pendingInput,0);
  assert.equal(root.used.providerCalls,2);
  assert.equal(other.pendingInput,77);
});

test('a lost ancestor claim or duplicate admission leaves all totals and delivery slots intact', () => {
  const root = op('reserveDelivery',{budget:op('create')});
  const child = op('narrow',{budget:root});
  const claimId = 'host-a';
  const first = op('admitModel',{budget:child,options:{inputTokens:12,claimId}});
  const ancestor = first.budget.parent;
  const dup = op('admitModel',{budget:ancestor,options:{inputTokens:1,claimId,phase:'delivery'}});
  assert.equal(dup.allowed,false);
  assert.deepEqual(dup.budget,ancestor);
  const stale = {...first.budget,parent:root};
  const held = op('settleModel',{budget:stale,options:{claim:first.claim},usage:{inputTokens:6}});
  assert.equal(held.pendingInput,12);
  assert.equal(held.used.providerCalls,0);
  assert.equal(held.parent.used.providerCalls,0);
  assert.ok(held.claimIssue);
});

test('a restored snapshot consumes outstanding claims once, without admitting late replays', () => {
  const initial = op('create',{options:{maxTotalTokens:1000}});
  const a = op('admitModel',{budget:initial,options:{inputTokens:20,outputTokens:9}});
  const b = op('admitModel',{budget:a.budget,options:{inputTokens:30,outputTokens:8}});
  const settled = op('recoverModels',{budget:b.budget});
  assert.deepEqual(settled.used,{inputTokens:50,rawInputTokens:50,outputTokens:17,toolCalls:0,providerCalls:2});
  assert.deepEqual(op('recoverModels',{budget:settled}),settled);
  assert.equal(settled.pendingInput + settled.pendingOutput,0);
  const late = op('settleModel',{budget:settled,options:{claim:a.claim},usage:{inputTokens:3}});
  assert.deepEqual(late.used,settled.used);
  const old = op('recoverModels',{budget:{...initial,pendingInput:30,pendingOutput:40}});
  assert.deepEqual(old.used,{inputTokens:30,rawInputTokens:30,outputTokens:40,toolCalls:0,providerCalls:1});
  assert.deepEqual(op('recoverModels',{budget:old}),old);
  const mismatch = evaluate({version:1,op:'budget',action:'recoverModels',now:1000,budget:{...b.budget,pendingInput:0}});
  assert.equal(mismatch.ok,false);
});

test('a stale aggregate cannot spend or release another pending claim', () => {
  const parent = op('create',{options:{maxTotalTokens:2000}});
  const child = op('narrow',{budget:parent});
  const options = {inputTokens:120, outputTokens:90};
  const a = op('admitModel',{budget:child,options});
  const b = op('admitModel',{budget:a.budget,options});
  for (const damage of [{pendingInput:120}, {pendingOutput:90}, {modelClaims:[]}, {modelClaims:null}]) {
    const budget = {...b.budget,parent:{...b.budget.parent,...damage}};
    const result = op('settleModel',{budget,options:{claim:a.claim},usage:{inputTokens:51}});
    assert.equal(result.pendingInput,240);
    assert.equal(result.parent.used.providerCalls,0);
    assert.ok(result.claimIssue);
    assert.equal(op('admitModel',{budget,options}).allowed,false);
  }
});
