import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoreTurn } from './sharedAgentCore.js';
import { createTurnEffects, reserveTurnEffect } from './turnEffects.js';
import { createRunBudget, recordUsage, budgetExhausted, chargedInputTokens } from './runBudget.js';
import { applyCodingBudget, codingIterations } from '../services/chat/codingProject.js';
import { bashTool } from '../tools/builtins/bashTool.js';

// Coding plan 2026-11-28, P0-3: the edit-and-test cycle. A project check that failed twice used to be
// refused a third time even after the code had changed, and after a completion-check correction a
// check that had passed could not run again. Only the shared reducer's real decisions are asserted
// here; the host never executes a call it does not permit.

const fileEdit = { id: 'file_edit', effect: 'write' };
const tools = [bashTool, fileEdit];
const turnWithTools = () => createCoreTurn({ allowedTools: ['bash', 'file_edit'], tools, limits: { rounds: 20 }, clock: () => 0 });
const failed = { ok: false, error: 'EXIT_NONZERO', code: 'EXIT_NONZERO', output: 'stdout:\n1 failing', meta: { exitCode: 1 } };
const passed = { ok: true, output: 'stdout:\nall passing', meta: { exitCode: 0 } };
const npmTest = id => ({ id, name: 'bash', arguments: { command: 'npm test' } });

/** One model round: request, the calls, and a result for every call the reducer permits. */
function round(turn, calls, resultFor) {
  turn.update('request');
  turn.update('calls', { calls });
  const permitted = Object.fromEntries(calls.map(call => [call.id, turn.permits(call.id)]));
  let executed = 0;
  turn.results(calls.map(call => {
    if (!permitted[call.id]) return { call, result: turn.rejectionResult(call.id) };
    executed += 1;
    return { call, result: resultFor(call) };
  }));
  return { permitted, executed };
}

test('a check that failed twice may run again after a write, and is still refused without one', () => {
  const withEdit = turnWithTools();
  assert.equal(round(withEdit, [npmTest('t1')], () => failed).executed, 1);
  assert.equal(round(withEdit, [npmTest('t2')], () => failed).executed, 1);
  assert.equal(round(withEdit, [{ id: 'e1', name: 'file_edit', arguments: { path: 'a.js', old_string: 'x', new_string: 'y' } }], () => ({ ok: true, output: 'edited' })).executed, 1);
  const third = round(withEdit, [npmTest('t3')], () => passed);
  assert.equal(third.permitted.t3, true, 'the code changed, so this is a new run');
  assert.equal(third.executed, 1);

  const without = turnWithTools();
  round(without, [npmTest('t1')], () => failed);
  round(without, [npmTest('t2')], () => failed);
  const refused = round(without, [npmTest('t3')], () => passed);
  assert.equal(refused.permitted.t3, false);
  assert.equal(refused.executed, 0, 'nothing changed: the identical failing run is not executed');
  assert.equal(without.rejection('t3'), 'REPEATED_FAILURE');
});

test('after a correction a passing check runs again, while a repeated effect is still refused', () => {
  const turn = turnWithTools();
  const push = id => ({ id, name: 'bash', arguments: { command: 'git push origin main' } });
  round(turn, [npmTest('t1')], () => passed);
  round(turn, [push('p1')], () => ({ ok: true, output: 'pushed' }));
  turn.update('request');
  turn.update('feedback', { repair: true });
  const again = round(turn, [npmTest('t2'), push('p2')], call => call.name === 'bash' && call.arguments.command === 'npm test' ? passed : { ok: true, output: 'pushed' });
  assert.equal(again.permitted.t2, true, 'a check repeats nothing outside the project');
  assert.equal(again.permitted.p2, false);
  assert.equal(turn.rejection('p2'), 'ALREADY_EXECUTED');
  assert.equal(again.executed, 1);
});

test('the turn ledger lets a member and the lead both run a check, but not replay a command of unknown effect', () => {
  const ledger = createTurnEffects();
  ledger.active = true;
  const lead = { id: 'lead' }, member = { id: 'member' };
  assert.equal(reserveTurnEffect(ledger, bashTool, { command: 'npm test' }, '/ws', member), null, 'a check is not recorded as an effect');
  assert.equal(reserveTurnEffect(ledger, bashTool, { command: 'npm test' }, '/ws', lead), null);
  const pushed = reserveTurnEffect(ledger, bashTool, { command: 'git push origin main' }, '/ws', member);
  pushed.finish({ ok: true, meta: { executionStarted: true } });
  assert.equal(reserveTurnEffect(ledger, bashTool, { command: 'git push origin main' }, '/ws', lead).result.error, 'TURN_EFFECT_ALREADY_ATTEMPTED');
});

test('coding budgets charge cache reads at a tenth, preserve explicit rounds and handle absent usage', () => {
  const budget = createRunBudget({ now: () => 0 });
  applyCodingBudget(budget);
  for (let i = 0; i < 20; i++) {
    recordUsage(budget, { inputTokens: chargedInputTokens({ usage: { input: 50000, cached: 45000 } }) });
  }
  assert.equal(budget.used.inputTokens, 190000);
  assert.equal(budgetExhausted(budget), null);
  assert.equal(budget.maxInputTokens, 1000000);
  assert.equal(chargedInputTokens({ usage: { input: 50000 } }), 50000);
  assert.equal(chargedInputTokens({}), null);
  assert.equal(codingIterations(18, true), 18);
  assert.equal(codingIterations(undefined, true), 64);
  assert.equal(codingIterations(undefined, false), undefined);
});
