import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { clearRefusals, searchRefused } from './engineRefusals.js';
import { hostedObservation, requestSearches } from './requestSearches.js';
import { initialTurnPolicy } from '../../../shared/agent/turnAccess.js';
import { limitsFound } from '../../testSupport/messageReading.js';
import { runWithRequestContext } from '../../runtime/requestScope.js';
import { createTurnToolPolicy } from '../chat/execution/turnToolPolicy.js';
import { registerTool, unregisterTool } from '../../tools/registryCore.js';
import { runSubAgent } from '../../agents/subAgent.js';
import { runSkill } from '../../agents/skillExecutor.js';

const refuse = () => ['google', 'duckduckgo'].forEach(engine => searchRefused(engine));
const search = { id: 'web_search', name: 'web_search', description: 'Search the web', effect: 'read', capability: 'network', category: 'research', requiresPermission: false, isConcurrencySafe: true,
  parametersSchema: { type: 'object', properties: { query: { type: 'string' } } }, run: async () => ({ ok: false, error: 'SEARCH_REFUSED', output: 'refused' }) };
beforeEach(() => clearRefusals());
after(() => { clearRefusals(); });

test('the search of the connection stands in while the engines refuse this computer, and Melo\'s own is put away', () => {
  const answers = options => { const { connection, ownPutAway } = requestSearches(options); return [connection, ownPutAway]; };
  const known = ['verified', 'builtin', 'unknown'];
  assert.deepEqual(known.map(hosted => answers({ hosted })), [[true, false], [false, false], [false, false]]);
  assert.deepEqual(answers({ hosted: 'verified', standInOnly: true }), [false, false]);
  searchRefused('google');
  assert.deepEqual(answers({ hosted: 'builtin' }), [false, false], 'the other engine can still be asked');
  refuse();
  assert.deepEqual(known.map(hosted => answers({ hosted })), [[true, true], [true, true], [false, false]], 'a connection nobody knows a search of keeps Melo\'s own');
  assert.deepEqual(answers({ hosted: 'verified', standInOnly: true }), [true, true]);
});

test('a finished search with its sources is an observation; one without sources is not', () => {
  const reply = sources => ({ text: 'Open at 8.', responseItems: [{ type: 'web_search_call', status: 'completed', action: { sources } }] });
  assert.equal(hostedObservation(reply([{ url: 'https://cafe.example/hours' }]), 'hosted:1').sources[0].reading, 'provider');
  assert.equal(hostedObservation(reply([]), 'hosted:1'), null);
  assert.equal(hostedObservation({ text: 'Open at 8.' }, 'hosted:1'), null);
});

test('the conversation: a refusal in the middle of a turn swaps the two searches, a limit of the user keeps both away', () => {
  const tools = [search, { id: 'calculator', name: 'calculator', description: 'c', parametersSchema: { type: 'object', properties: {} } }];
  const owner = () => createTurnToolPolicy({ graphState: { promptTools: tools, visibleToolIds: tools.map(tool => tool.id), promptSections: [{ id: 'tools', text: '' }],
    searchPlan: { backend: 'browser', nativeSearchAvailable: false, nativeSearchFallback: true, availableTools: ['web_search'], instructions: '', network: {} } },
  config: { toolCalling: 'legacy' }, delegatedModelConfig: { model: 'opaque' }, assignments: [], env: {}, latestUserMessage: 'x', context: { requestToolPolicy: initialTurnPolicy() } });
  const turn = owner(), before = turn.round();
  assert.deepEqual([before.leadNativeSearch, before.isVisible('web_search')], [false, true]);
  refuse();
  const swapped = turn.round();
  assert.deepEqual([swapped.leadNativeSearch, swapped.isVisible('web_search'), swapped.isVisible('calculator')], [true, false, true]);
  assert.ok(!swapped.roundSession.definitions.some(row => row.name === 'web_search'));
  assert.equal(swapped.isRestricted('web_search'), false, 'nobody forbade it');
  turn.amend([{ text: '不要联网', reading: limitsFound('noNetwork') }]);
  assert.deepEqual([turn.round().leadNativeSearch, turn.round().isVisible('web_search'), turn.round().isRestricted('web_search')], [false, false, true]);
});

test('a member and a skill do the same, each for its own connection', async t => {
  registerTool(search);
  t.after(() => unregisterTool('web_search'));
  const seen = [], told = [], call = '<tool_call>{"id":"s","name":"web_search","arguments":{"query":"hours"}}</tool_call>';
  const replyFn = async options => { seen.push([options.nativeWebSearchEnabled, /web_search/.test(options.systemPrompt)]); told.push(/has been replaced/.test(JSON.stringify(options.messages))); if (seen.length > 1) return 'Open at 8.'; refuse(); return call; };
  const config = authMode => ({ authMode, toolCalling: 'legacy', apiKey: 'sk-test', baseUrl: 'https://example.test', model: 'gpt-6-luna' });
  const scope = { capabilityScope: { agentId: 'main', legacy: true } };
  const skill = { id: 'hours', name: 'hours', type: 'executable', description: 'd', systemPrompt: 'Find opening hours.', maxIterations: 4, toolWhitelist: ['web_search'] };
  const loops = {
    member: authMode => runSubAgent({ task: 'opening hours', allowedToolIds: ['web_search'], nativeWebSearch: false, config: config(authMode), replyFn, maxIterations: 3 }),
    delegated: authMode => runSubAgent({ task: 'opening hours', allowedToolIds: ['web_search'], config: config(authMode), replyFn, maxIterations: 3 }),
    skill: authMode => runSkill({ skill, task: 'opening hours', config: config(authMode), replyFn }),
  };
  for (const [name, run] of Object.entries(loops)) for (const [authMode, after] of [['codex', [true, false]], ['api-key', [false, true]]]) {
    clearRefusals(); seen.length = 0; told.length = 0;
    await runWithRequestContext(scope, () => run(authMode));
    assert.deepEqual(seen.slice(0, 2), [[false, true], after], `${name} on ${authMode}`);
    assert.equal(told[1], authMode === 'codex', `${name} on ${authMode}: the model learns that the name now stands for another search`);
  }
});
