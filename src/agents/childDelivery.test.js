import test from 'node:test';
import assert from 'node:assert/strict';
import { runSubAgent, runSkill, withLegacyAgentFixture } from '../testSupport/directAgentFixture.js';
import { registerTool, unregisterTool } from '../tools/registry.js';
import { createRunBudget, reserveDelivery, recordUsage } from '../runtime/runBudget.js';
import { currentRequestContext } from '../runtime/requestScope.js';
import { createRequestContext } from '../runtime/requestContext.js';
import { createHandoff } from './handoff.js';
const config = { authMode: 'unset', model: 'fixture', replyLanguage: 'zh' };
const confirmed = 'Sydney Harbour Halloween starts at 18:00.';
const open = 'Whether tickets are left could not be settled.';
for (const member of [true, false]) for (const limit of ['rounds', 'calls', 'time', 'tokens', 'hard-deadline', 'cancel']) test(`${member ? 'member' : 'skill'} delivers findings once at ${limit}; no forbidden effects`, async t => {
  let effects = 0, work = 0, deliveries = 0, now = 1000;
  const controller = new AbortController();
  const budget = reserveDelivery(createRunBudget({ now: () => now }));
  // MCP read receipts retain structured public sources through the real executor.
  // A generic fixture tool's completionSources are deliberately not trusted.
  const tool = { id: 'mcp:child_delivery_read', name: 'read', description: 'Read the isolated activity source', requiresPermission: false, readOnly: true,
    parametersSchema: { type: 'object', properties: {} }, run: async (_args, ctx) => {
      effects++;
      if (limit === 'calls') recordUsage(budget, { toolCalls: budget.maxToolCalls - budget.used.toolCalls });
      if (limit === 'time') now = budget.deadlineAt - 120000;
      if (limit === 'tokens') { const pool = currentRequestContext().budget; recordUsage(pool, { inputTokens: pool.maxInputTokens - pool.delivery.inputTokens - pool.used.inputTokens }); }
      return { ok: true, output: 'Concert is in Sydney. Harbour Halloween activity confirmed; ticket availability is still unknown.', completionSources: [{url:'https://fixture.invalid/activity', reading:'extracted', content:confirmed}] };
    } };
  registerTool(tool); t.after(() => unregisterTool(tool.id));
  const replyFn = async request => {
    if (request.purpose === 'limit-delivery') {
      deliveries++; assert.equal(request.maxTokens, 8192); assert.equal(request.workspacePath, null);
      assert.equal(request.nativeWebSearchEnabled, false); assert.equal(request.nativeImageGenerationEnabled, false);
      assert.deepEqual(request.tools, []); assert.match(JSON.stringify(request.messages), /Harbour Halloween/);
      return `${confirmed}\n\n${open}`;
    }
    work++; return `<tool_call>${JSON.stringify({id:'read-'+work,name:tool.id,arguments:{}})}</tool_call>`;
  };
  const options = { config, replyFn, sseEmitter: kind => { if (limit === 'cancel' && kind === 'tool_calls_done') controller.abort(new Error('user stop')); if (limit === 'hard-deadline' && kind === 'tool_calls_done') controller.abort(new DOMException('Member time budget exhausted', 'TimeoutError')); }, signal: controller.signal, allowedToolIds: [tool.id], task: 'Find the concert city and same-day activities and verify tickets.' };
  const context = createRequestContext({ config, signal:controller.signal });
  const invoke = () => member ? runSubAgent({ ...options, maxTokens: 200000, maxIterations: limit === 'rounds' ? 1 : 20 })
    : runSkill({ ...options, skill:{id:'delivery-fixture',name:'fixture',type:'executable',systemPrompt:'Read and verify activities',maxIterations:limit === 'rounds' ? 1 : 12,toolWhitelist:[tool.id]} });
  const result = await withLegacyAgentFixture(invoke, {...context,budget});
  assert.equal(effects, 1); assert.equal(work, 1);
  if (limit === 'cancel') {
    assert.equal(deliveries, 0); assert.equal(result.ok, false);
    assert.equal(result.meta.completion.outcome, 'cancelled'); assert.equal(result.meta.completion.completedSteps, 1);
    assert.doesNotMatch(result.output, /Harbour Halloween|ticket availability/, 'cancellation does not dump raw tool evidence into the reply');
    assert.equal(createHandoff(options.task, result, {}).status, 'cancelled');
    return;
  }
  if (limit === 'hard-deadline') {
    // No time for another request; the pages it read are handed over, and nobody is told that it was cancelled.
    assert.equal(deliveries, 0); assert.equal(result.meta.completion.outcome, 'budget_exhausted'); assert.notEqual(result.meta.aborted, true);
    if (member) assert.ok(JSON.stringify(result.meta.observations).includes('Harbour Halloween'));
    return;
  }
  assert.equal(deliveries, 1); assert.equal(result.error, 'GOAL_INCOMPLETE');
  assert.equal(result.meta.completion.reason, 'LIMIT_DELIVERED'); assert.equal(result.meta.completion.outcome, 'partial');
  assert.ok(result.output.startsWith(`${confirmed}\n\n${open}`), 'what was written from the evidence is handed over as it is');
  assert.deepEqual(result.meta.completion.evidenceIds, ['read-1:source:0']); assert.equal(result.meta.completion.completedSteps, 1);
  assert.match(result.output, /继续/); assert.equal(result.ok, false);
  const handoff = createHandoff(options.task, result, {});
  assert.equal(handoff.completion.outcome, 'partial'); assert.ok(handoff.conclusion.includes(confirmed));
  assert.equal(handoff.status, 'failed');
});
