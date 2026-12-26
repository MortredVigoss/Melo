import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunBudget, reserveDelivery, budgetExhausted, recordUsage, admitModel, settleModel, narrowBudget, requestTimeoutMs } from './runBudget.js';

test('time, calls and input caps preserve a single delivery request and a tool-free check', () => {
  for (const cause of ['time', 'calls', 'tokens']) {
    let now = 0;
    const budget = reserveDelivery(createRunBudget({ now: () => now }));
    if (cause === 'time') now = budget.deadlineAt - 60000;
    if (cause === 'calls') recordUsage(budget, { toolCalls: budget.maxToolCalls });
    if (cause === 'tokens') recordUsage(budget, { inputTokens: budget.maxInputTokens - budget.delivery.inputTokens });
    assert.ok(budgetExhausted(budget), cause);
    assert.equal(admitModel(budget, { inputTokens: 1000 }).allowed, false);
    const delivery = admitModel(budget, { phase: 'delivery', inputTokens: 1000 });
    assert.equal(delivery.allowed, true, cause);
    assert.equal(budget.delivery.outputTokens, 8192);
    assert.equal(admitModel(budget, { phase: 'delivery', inputTokens: 1 }).allowed, false);
    settleModel(budget, delivery.claim, { inputTokens: 900 });
    const check = admitModel(budget, { phase: 'delivery-check', inputTokens: 1000 });
    assert.equal(check.allowed, true);
    settleModel(budget, check.claim, { inputTokens: 900 });
    assert.equal(budget.used.providerCalls, 2);
    assert.equal(budget.pendingInput, 0);
  }
});
test('parallel child model claims and timeouts cannot consume the root delivery reservation', () => {
  let now = 0;
  const parent = reserveDelivery(createRunBudget({ now: () => now }));
  const a = reserveDelivery(narrowBudget(parent)), b = reserveDelivery(narrowBudget(parent));
  const space = parent.maxInputTokens - parent.delivery.inputTokens;
  const claim = admitModel(a, { inputTokens: space - a.delivery.inputTokens - 10 });
  assert.equal(claim.allowed, true);
  assert.equal(admitModel(b, { inputTokens: a.delivery.inputTokens + 20 }).allowed, false);
  settleModel(a, claim.claim, { inputTokens: 500 });
  assert.equal(parent.pendingInput, 0);
  now = parent.deadlineAt - 60000;
  assert.equal(requestTimeoutMs(a, { phase: 'delivery' }), 0);
  assert.equal(admitModel(a, { phase: 'delivery', inputTokens: 1 }).allowed, false);
  assert.equal(admitModel(parent, { phase: 'delivery', inputTokens: 1000 }).allowed, true);
});
test('a request the service refused costs no tokens; one that broke off costs what is known of it', async () => {
  const { budgetOperation } = await import('./policyBridge.js');
  const budget = reserveDelivery(createRunBudget({ now: 1, overrides: { maxTotalTokens: 400000 } }));
  const long = { inputTokens: 200000, outputTokens: 20000 };
  const attempt = (failure, reported) => { const { allowed, claim } = admitModel(budget, long); assert.equal(allowed, true); settleModel(budget, claim, { failure, ...reported }); };
  for (const failure of [{ kind: 'http', status: 503 }, { kind: 'http', status: 503 }, { kind: 'network' }, { kind: 'stalled' }, { kind: 'stream' }]) attempt(failure);
  assert.deepEqual([budget.used.inputTokens, budget.used.outputTokens, budget.used.providerCalls], [0, 0, 5]);
  assert.deepEqual([budget.pendingInput, budget.pendingOutput], [0, 0]);
  attempt({ kind: 'stream' }, { inputTokens: 70, rawInputTokens: 700 });
  assert.deepEqual([budget.used.inputTokens, budget.used.rawInputTokens], [70, 700], 'as the service reported it');
  attempt({ kind: 'stream', receivedTokens: 30 });
  assert.deepEqual([budget.used.inputTokens, budget.used.outputTokens], [200070, 30]);
  // The one write-up of a run is asked for again when the service refused it, also over the bridge of the phones.
  const call = (state, action, options, usage) => JSON.parse(JSON.stringify(budgetOperation({ budget: state, action, options, usage, now: 1000 })));
  const run = call(call(null, 'create'), 'reserveDelivery');
  const again = failure => { const first = call(run, 'admitModel', { phase: 'delivery', inputTokens: 10 }); return call(call(first.budget, 'settleModel', { claim: first.claim }, { failure }), 'admitModel', { phase: 'delivery', inputTokens: 10 }).allowed; };
  assert.equal(again({ kind: 'http', status: 503 }), true);
  assert.equal(again({ kind: 'stream', receivedTokens: 5 }), false);
});
test('duplicate refusals do not release a later delivery or spend its allowance', () => {
  for (const phase of ['delivery', 'delivery-check']) {
    const pool = reserveDelivery(createRunBudget({ now: 1 }));
    const request = () => admitModel(pool, { phase, inputTokens: 700 });
    const rejected = request();
    const refusal = {failure:{kind:'http',status:503}};
    settleModel(pool, rejected.claim, refusal);
    const retry = request();
    assert.ok(retry.allowed);
    settleModel(pool, rejected.claim, refusal);
    assert.equal(request().allowed, false);
    assert.equal(pool.pendingInput, 700);
    assert.equal(pool.used.providerCalls, 1);
    settleModel(pool, retry.claim, {inputTokens:83});
    settleModel(pool, retry.claim, refusal);
    assert.equal(pool.claimIssue, 'BUDGET_CLAIM_CONFLICT');
    assert.equal(request().allowed, false);
    assert.equal(pool.pendingInput, 0);
    assert.equal(pool.used.providerCalls, 2);
    assert.equal(pool.used.inputTokens, 83);
  }
});

test('a real hard deadline cannot be bypassed by delivery phase', () => {
  let now = 0;
  const budget = reserveDelivery(createRunBudget({ now: () => now }));
  now = budget.deadlineAt;
  for (const phase of ['work', 'delivery', 'delivery-check']) assert.equal(admitModel(budget, { phase, inputTokens: 1 }).allowed, false);
  assert.equal(budget.used.providerCalls, 0);
});

test('member total tokens reserve output, account actual output and protect siblings and ancestors', () => {
  const root = reserveDelivery(createRunBudget({ now: 1 }));
  const parent = reserveDelivery(narrowBudget(root, { maxInputTokens: 64000, maxTotalTokens: 64000 }));
  const a = reserveDelivery(narrowBudget(parent, { maxInputTokens: 32000, maxTotalTokens: 32000 }));
  const b = reserveDelivery(narrowBudget(parent, { maxInputTokens: 32000, maxTotalTokens: 32000 }));
  const first = admitModel(a, { inputTokens: 1000, outputTokens: 10000 });
  assert.equal(first.allowed, true);
  assert.equal(parent.pendingOutput, 10000);
  assert.equal(admitModel(b, { inputTokens: 1000, outputTokens: 30000 }).allowed, false);
  settleModel(a, first.claim, { inputTokens: 1000, outputTokens: 1000 });
  assert.equal(parent.used.outputTokens, 1000);
  assert.equal(root.used.outputTokens, undefined, 'root input-token budget retains its semantics');
  assert.equal(parent.pendingOutput, 0);
  recordUsage(a, { inputTokens: a.maxTotalTokens - a.delivery.inputTokens - a.delivery.outputTokens - 2048 - a.used.inputTokens - a.used.outputTokens });
  assert.equal(admitModel(a, { inputTokens: 1 }).allowed, false);
  const delivery = admitModel(a, { phase: 'delivery', inputTokens: 1000, outputTokens: 8192 });
  assert.equal(delivery.allowed, true);
  settleModel(a, delivery.claim, { inputTokens: 1000, outputTokens: 2000 });
  assert.equal(admitModel(a, { phase: 'delivery-check', inputTokens: 1000, outputTokens: 2048 }).allowed, true);
});

test('compact member reserves survive the native budget bridge, siblings and strict exhaustion', async () => {
  const { budgetOperation } = await import('./policyBridge.js');
  const call = (budget, action, options = {}, usage = {}) => JSON.parse(JSON.stringify(
    budgetOperation({ budget, action, options, usage, now: 1000 }),
  ));
  const root = call(call(null, 'create'), 'reserveDelivery');
  const child = call(root, 'narrow', { deadlineMs: 60000, maxInputTokens: 4000 });
  const member = call(call(child, 'memberLimit', { maxTokens: 4000 }), 'reserveDelivery');
  assert.equal(call(member, 'workRemaining'), 30000);
  assert.equal(call(member, 'outputLimit', { inputTokens: 100 }), 1149);
  assert.equal(call(member, 'outputLimit', { phase: 'delivery', cap: 8192 }), 2000);
  assert.equal(call(member, 'outputLimit', { phase: 'delivery-check', cap: 2048 }), 500);
  const first = call(call(member, 'narrow'), 'admitModel', { inputTokens: 100, outputTokens: 1149 });
  assert.equal(first.allowed, true);
  const sibling = call(first.budget.parent, 'narrow');
  assert.equal(call(sibling, 'outputLimit'), 0);
  assert.equal(call(sibling, 'admitModel', { outputTokens: 1 }).allowed, false);
  const settled = call(first.budget, 'settleModel', { claim: first.claim }, { inputTokens: 100, outputTokens: 150 });
  assert.equal(call(settled.parent, 'outputLimit', { inputTokens: 100 }), 899);
  assert.equal(settled.parent.parent.pendingInput, 0);
});
