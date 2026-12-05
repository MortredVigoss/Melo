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
const unsupported = 'Tickets are definitely available for every activity.';
for (const member of [true, false]) for (const limit of ['rounds', 'calls', 'time', 'tokens', 'cancel']) test(`${member ? 'member' : 'skill'} delivers findings once at ${limit}; no forbidden effects`, async t => {
  let effects = 0, work = 0, deliveries = 0, checks = 0, now = 1000;
  let checkRequest;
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
      return `${confirmed}\n\n${unsupported}`;
    }
    if (request.purpose === 'limit-check') {
      checks++; assert.deepEqual(request.tools, []);
      checkRequest = request;
      return JSON.stringify({ decision:'partial', reasonType:'unavailable', requirements:[
        {text:'same-day activity and start time',kind:'external_fact',status:'met',evidenceIds:['read-1:source:0']},
        {text:'ticket availability',kind:'external_fact',status:'missing',evidenceIds:[]},
      ], supportedPassages:[{text:confirmed,evidenceId:'read-1:source:0',evidenceQuote:confirmed}] });
    }
    work++; return `<tool_call>${JSON.stringify({id:'read-'+work,name:tool.id,arguments:{}})}</tool_call>`;
  };
  const options = { config, replyFn, sseEmitter: kind => { if (limit === 'cancel' && kind === 'tool_calls_done') controller.abort(new Error('user stop')); }, signal: controller.signal, allowedToolIds: [tool.id], task: 'Find the concert city and same-day activities and verify tickets.' };
  const context = createRequestContext({ config, signal:controller.signal });
  const invoke = () => member ? runSubAgent({ ...options, maxTokens: 200000, maxIterations: limit === 'rounds' ? 1 : 20 })
    : runSkill({ ...options, skill:{id:'delivery-fixture',name:'fixture',type:'executable',systemPrompt:'Read and verify activities',maxIterations:limit === 'rounds' ? 1 : 12,toolWhitelist:[tool.id]} });
  const result = await withLegacyAgentFixture(invoke, {...context,budget});
  assert.equal(effects, 1); assert.equal(work, 1);
  if (limit === 'cancel') {
    assert.equal(deliveries, 0); assert.equal(checks, 0); assert.equal(result.ok, false);
    assert.equal(result.meta.completion.outcome, 'cancelled'); assert.equal(result.meta.completion.completedSteps, 1);
    assert.doesNotMatch(result.output, /Harbour Halloween|ticket availability/, 'cancellation does not dump raw tool evidence into the reply');
    assert.equal(createHandoff(options.task, result, {}).status, 'cancelled');
    return;
  }
  assert.equal(deliveries, 1); assert.equal(checks, 1); assert.equal(result.error, 'GOAL_INCOMPLETE');
  const evidence = JSON.parse(checkRequest.messages.at(-1).content);
  const source = evidence.observations.find(row => row.id === 'read-1:source:0');
  assert.equal(source?.text, confirmed, JSON.stringify(evidence.observations));
  assert.equal(source.type, 'source'); assert.equal(source.ok, true); assert.equal(source.executed, true);
  assert.equal(evidence.candidate, `${confirmed}\n\n${unsupported}`);
  assert.equal(result.meta.completion.reason, 'LIMIT_DELIVERED'); assert.equal(result.meta.completion.outcome, 'partial');
  assert.ok(result.output.includes(confirmed), 'the exact verified source paragraph remains useful');
  assert.ok(!result.output.includes(unsupported), 'the unsupported ticket claim is removed, not merely disclaimed');
  assert.match(result.output, /ticket availability/);
  assert.deepEqual(result.meta.completion.evidenceIds, ['read-1:source:0']); assert.equal(result.meta.completion.completedSteps, 1);
  assert.match(result.output, /继续/); assert.equal(result.ok, false);
  const handoff = createHandoff(options.task, result, {});
  assert.equal(handoff.completion.outcome, 'partial'); assert.ok(handoff.conclusion.includes(confirmed));
  assert.ok(!handoff.conclusion.includes(unsupported)); assert.equal(handoff.status, 'failed');
});
