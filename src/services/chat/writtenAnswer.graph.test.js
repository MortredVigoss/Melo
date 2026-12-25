// An answer the Agent has written is never lost (2026-12-26): it marked one point as open, was asked to go on
// with it, and then the turn could not continue. The user gets the answer as it stood, with that point named.
import { removeTraceFixtureHome } from '../../testSupport/traceFixtureHome.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

await test('a written answer survives the end of its turn', async t => {
  const home = mkdtempSync(join(tmpdir(), 'melo-written-answer-'));
  const oldHome = process.env.MELO_HOME, oldCalling = process.env.MELO_FUNCTION_CALLING;
  process.env.MELO_HOME = home; process.env.MELO_FUNCTION_CALLING = 'legacy';
  const { runChatAgentExecutionGraph } = await import('./chatExecutionRunner.js');
  const { saveState } = await import('../../state/stateStore.js');
  const { bootstrapBuiltinTools, registerTool, unregisterTool } = await import('../../tools/registry.js');
  const { runSubAgent, runSkill } = await import('../../testSupport/directAgentFixture.js');
  const { runtimeMessage } = await import('../../../shared/agent/runtimeMessages.js');
  bootstrapBuiltinTools();
  let lookups = 0;
  const tool = { id: 'fixture_lookup', name: 'fixture_lookup', description: 'Look up a fixture', capability: 'runCommands', effect: 'read', requiresPermission: false,
    parametersSchema: { type: 'object', properties: { page: { type: 'number' } } }, run: async () => { lookups++; return { ok: false, error: 'LOOKUP_DOWN', output: 'The fixture is down.' }; } };
  registerTool(tool);
  let notes = 0;
  const writer = { id: 'fixture_note', name: 'fixture_note', description: 'Save a note', capability: 'runCommands', effect: 'write', requiresPermission: false,
    parametersSchema: { type: 'object', properties: {} }, run: async () => { notes++; return { ok: true, output: 'Saved.' }; } };
  registerTool(writer);
  t.after(async () => {
    unregisterTool(tool.id); unregisterTool(writer.id); await removeTraceFixtureHome(home);
    if (oldHome === undefined) delete process.env.MELO_HOME; else process.env.MELO_HOME = oldHome;
    if (oldCalling === undefined) delete process.env.MELO_FUNCTION_CALLING; else process.env.MELO_FUNCTION_CALLING = oldCalling;
  });
  const goal = 'When does the harbour market open, and is entry free?', open = 'whether entry is free';
  const written = `The market opens at nine.\n[UNCERTAIN: ${open}]`, delivered = `The market opens at nine.\n\n${runtimeMessage('openClaim', 'en', { claim: open })}`;
  const config = { replyLanguage: 'en', authMode: 'unset', apiKey: '', baseUrl: '', model: 'opaque', toolCalling: 'legacy' };
  let page = 0;
  const failing = () => Array.from({ length: 4 }, () => `<tool_call>${JSON.stringify({ id: `look-${++page}`, name: tool.id, arguments: { page } })}</tool_call>`).join('\n');
  const endings = {
    'the connection is lost': () => { throw new Error('connection lost'); },
    'its tools fail again and again': failing,
  };
  const script = ending => { let n = 0; return async () => ++n === 1 ? written : ending(n); };

  let serial = 0;
  async function lead(createReply) {
    const id = `written-${++serial}`, events = [];
    const chat = { id, title: 'fixture', mode: 'chat', projectId: null, agentId: 'main', messages: [{ id: 'u', role: 'user', content: goal }], sessionMemory: [] };
    const state = { projects: [], chats: [chat], tasks: [], approvals: [], artifacts: [], commandRuns: [], externalConnectors: [],
      agentProfiles: { main: { id: 'main', name: 'Fixture', model: 'opaque', tools: ['local-command'], skills: [], channels: {}, collaboration: { canDelegate: false } } }, projectAgentOverrides: {},
      settings: { selectedProjectId: null, selectedChatId: id, selectedAgentId: 'main', activeMode: 'chat', promptHistory: [] } };
    await saveState(state);
    const result = await runChatAgentExecutionGraph({ config, state, chat, workspace: { rootPath: home, exists: true, entries: [], filePaths: [], fileCount: 0, commandTemplates: [], commandRuns: [] },
      connectors: [], skills: [], latestUserMessage: goal, agentId: 'main', sseEmitter: (type, event) => events.push(event), _dependencies: { turnTimeoutMs: 20 * 60_000, getEmbedding: async () => null, createReply } });
    return { output: result.normalizedReply.content, completion: result.normalizedReply.completion, events };
  }

  for (const [name, ending] of Object.entries(endings)) {
    await t.test(`the lead delivers it when ${name}`, async () => {
      lookups = 0;
      const { output, completion, events } = await lead(script(ending));
      assert.equal(output, delivered);
      assert.deepEqual([completion.outcome, completion.reason], ending === failing ? ['partial', 'NO_TOOL_SUCCEEDED'] : ['completed', 'OPEN_CLAIM']);
      assert.ok(events.some(event => event.id === 'core:stop' && event.status === 'failed'), 'the record still says how the turn ended');
      if (ending === failing) assert.ok(lookups >= 8, 'the tool really failed again and again');
    });
    for (const [kind, run] of [['member', options => runSubAgent({ ...options, maxIterations: 12, maxTokens: 200000 })], ['skill', options => runSkill({ ...options, skill: { id: 'market', name: 'Market', type: 'executable', systemPrompt: 'Look it up', maxIterations: 12, toolWhitelist: [tool.id] } })]]) {
      await t.test(`a ${kind} hands it over when ${name}`, async () => {
        const result = await run({ task: goal, config, allowedToolIds: [tool.id], replyFn: script(ending) });
        assert.equal(result.output, delivered);
      });
    }
  }

  // This connection has no reader of the request: only the answer itself says that something was done (2026-12-26).
  await t.test('an answer that says something was done without a tool goes back once, and never out unmarked', async () => {
    const claim = 'The note is saved.\n[DONE: saved the note]', save = `<tool_call>${JSON.stringify({ id: 'save', name: writer.id, arguments: {} })}</tool_call>`;
    const run = async steps => { let n = 0; const result = await lead(async () => steps[Math.min(n++, steps.length - 1)]); return { ...result, requests: n }; };
    const done = await run([claim, save, claim]);
    assert.deepEqual([done.output, done.completion.reason, done.requests, notes], ['The note is saved.', 'ACTIONS_RECORDED', 3, 1]);
    const straight = await run([save, claim]);
    assert.deepEqual([straight.output, straight.requests, notes], ['The note is saved.', 2, 2], 'with a receipt nothing is asked again');
    const kept = await run([claim]);
    assert.deepEqual([kept.output, kept.completion.reason, kept.requests, notes], [`The note is saved.\n\n${runtimeMessage('actionNotPerformed', 'en')}`, 'REQUESTED_ACTION_NOT_PERFORMED', 2, 2]);
    const plain = await run(['17 × 23 + 9 = 400.']);
    assert.deepEqual([plain.output, plain.requests], ['17 × 23 + 9 = 400.', 1], 'an ordinary answer costs no further request');
  });

  await t.test('without a written answer the turn fails as before, and a stopped turn delivers nothing', async () => {
    await assert.rejects(lead(async () => { throw new Error('connection lost'); }), /connection lost/);
    const stopped = await lead(async () => failing());
    assert.doesNotMatch(stopped.output, /market opens/); assert.equal(stopped.completion.reason, 'REPEATED_TOOL_FAILURE');
  });
});
