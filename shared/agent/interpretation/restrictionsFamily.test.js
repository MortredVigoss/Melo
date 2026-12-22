import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_LOOP_CONTRACT } from '../loopContract.js';
import { interpretedLimits } from './limits.js';
import { parseInterpretation } from './parse.js';
import { LIMIT_NAMES } from './schema.js';
import { TURN_LIMITS, initialTurnPolicy, narrowTurnPolicy, hasNewLimits } from '../turnAccess.js';
import { getRequestNetworkPolicy, hostedToolAllowed, requestAllowsTool, usesNetwork } from '../retrieval/requestPolicy.js';
import { planRequest } from '../search.js';
import { goalCandidate, startGoal } from '../goal.js';

const text = 'bitte so, wie ich es beschrieben habe';
const reading = (names, { mode = 'model', message = text } = {}) => ({ modes: { restrictions: mode }, ...parseInterpretation(JSON.stringify({ taskType: 'factual', risk: 'normal',
  restrictions: names.map(limit => ({ limit, quote: message, standing: false })), requestedEffects: [], needsCurrentData: false, continuesPrevious: false, replyLanguage: 'de', refersToPreviousAttachment: false, linksToRead: [] }), { text: message }) });
const policy = (names, options) => initialTurnPolicy(options?.message || text, [], reading(names, options));
const tools = ['web_search', 'fetch_url', 'native_web_search', 'file_read', 'file_write', 'file_edit', 'file_delete', 'file_move', 'bash', 'search_history', 'delegate', 'route_task', 'image_generation', 'phone_use', 'phone_action', 'calculator'];
const blocked = limits => tools.filter(id => !requestAllowsTool(id, limits));

test('each limit closes exactly the tools it is about', () => {
  const files = ['file_write', 'file_edit', 'file_delete', 'file_move'], phone = ['phone_use', 'phone_action'];
  for (const [name, expected] of Object.entries({
    noTools: tools, noNetwork: ['web_search', 'fetch_url', 'native_web_search', 'image_generation'], network: ['web_search', 'fetch_url', 'native_web_search', 'image_generation'],
    noSearch: ['web_search', 'native_web_search'], contextOnly: ['web_search', 'fetch_url', 'native_web_search', 'file_read', 'bash', 'image_generation'],
    noLocalTools: tools.filter(id => !['web_search', 'fetch_url', 'native_web_search', 'image_generation'].includes(id)),
    readFiles: ['file_read'], writeFiles: files, runCommands: ['bash'], knowledgeMemory: ['search_history'], generateMedia: ['image_generation'], delegate: ['delegate', 'route_task'],
    write: ['file_write'], edit: ['file_edit'], delete: ['file_delete'], move: ['file_move'], generate_media: ['image_generation'], operate_device: phone,
  })) assert.deepEqual(blocked(policy([name])), expected, name);
  // Every limit the reader can report reaches the policy.
  for (const name of LIMIT_NAMES) assert.ok(TURN_LIMITS.some(key => policy([name])[key] === true), name);
  assert.deepEqual(blocked(policy([])), []);
});

test('the interpretation can only add limits, never lift one', () => {
  const message = 'do not go online';
  const rules = initialTurnPolicy(message);
  assert.equal(rules.fetchForbidden, true);
  assert.deepEqual(policy([], { message }), rules);
  assert.deepEqual(policy(['writeFiles'], { message }), { ...rules, deny_writeFiles: true });
  assert.deepEqual(policy(['noTools'], { mode: 'shadow' }), initialTurnPolicy(text), 'shadow changes nothing');
  const parent = narrowTurnPolicy({}, policy(['delete']));
  assert.equal(narrowTurnPolicy({}, parent).deny_delete, true, 'members inherit it'); assert.equal(hasNewLimits({}, parent), true);
});

test('declarations and arguments decide at dispatch', () => {
  const noWrites = policy(['writeFiles']), noMedia = policy(['generateMedia']);
  const command = kind => ({ id: 'bash', capability: 'runCommands', effectFor: () => kind });
  assert.equal(requestAllowsTool(command('unknown'), noWrites), true, 'a catalog has no command yet');
  for (const [kind, allowed] of [['read', true], ['compute', true], ['unknown', false], ['write', false]]) assert.equal(requestAllowsTool(command(kind), noWrites, { command: 'x' }), allowed, kind);
  assert.equal(requestAllowsTool(command('unknown'), policy(['noSearch']), { command: 'x' }), true);
  const picture = { id: 'image', capability: args => args.action === 'info' ? 'readFiles' : 'generateMedia' };
  assert.equal(requestAllowsTool(picture, noMedia), true); assert.equal(requestAllowsTool(picture, noMedia, { action: 'info' }), true); assert.equal(requestAllowsTool(picture, noMedia, { action: 'generate' }), false);
  const document = { id: 'custom', capability: ['readFiles', 'writeFiles'] }, either = { id: 'custom', capability: { anyOf: ['readFiles', 'writeFiles'] } };
  assert.equal(requestAllowsTool(document, noWrites, {}), false); assert.equal(requestAllowsTool(either, noWrites, {}), true);
  assert.equal(requestAllowsTool({ id: 'custom', capability: () => { throw new Error('x'); } }, noWrites, {}), false); assert.equal(requestAllowsTool({ id: 'custom', capability: () => { throw new Error('x'); } }, {}, {}), true);
});

test('an effect closes every tool that would have it, whatever the tool calls itself', () => {
  const allowed = (limit, tool, args) => requestAllowsTool(tool, policy([limit]), args);
  const picture = { id: 'image', capability: args => args.action === 'info' ? 'readFiles' : ['generateMedia', ...(args.output ? ['writeFiles'] : [])] };
  assert.equal(allowed('generate_media', picture, { action: 'generate' }), false); assert.equal(allowed('generate_media', picture, { action: 'info' }), true);
  assert.equal(allowed('delete', picture, { action: 'generate', output: 'a.png' }), true, 'saving a new picture deletes nothing');
  const files = id => ({ id, capability: 'writeFiles' }), read = { action: 'read' };
  assert.equal(allowed('write', files('xlsx'), {}), false); assert.equal(allowed('delete', files('xlsx'), {}), true);
  const pdf = { id: 'pdf', capability: args => args.action === 'read' ? 'readFiles' : ['writeFiles', 'readFiles'] };
  assert.equal(allowed('write', pdf, { action: 'merge' }), false); assert.equal(allowed('write', pdf, read), true); assert.equal(allowed('write', pdf), true, 'a catalog has no action yet');
  assert.equal(allowed('edit', files('file_restore'), { action: 'restore' }), false); assert.equal(allowed('edit', files('file_restore'), { action: 'list' }), true);
  for (const limit of ['write', 'edit', 'delete', 'move']) assert.equal(allowed(limit, { id: 'development_job', capability: ['readFiles', 'writeFiles', 'runCommands'] }, {}), false, limit);
  assert.equal(allowed('generate_media', { id: 'poster', capability: 'generateMedia' }, {}), false);
  assert.equal(allowed('write', 'reminder', { action: 'set' }), false); assert.equal(allowed('delete', 'reminder', { action: 'cancel' }), false); assert.equal(allowed('write', 'reminder', { action: 'list' }), true); assert.equal(allowed('write', 'reminder'), true);
});

test('files stay unread under a limit on reading, also through a command or an index', () => {
  const limits = policy(['readFiles']), command = kind => ({ id: 'bash', capability: 'runCommands', effectFor: () => kind });
  assert.equal(requestAllowsTool(command('read'), limits, { command: 'x' }), false); assert.equal(requestAllowsTool(command('compute'), limits, { command: 'x' }), true); assert.equal(requestAllowsTool(command('read'), limits), true);
  assert.equal(requestAllowsTool('knowledge', limits, { action: 'index' }), false); assert.equal(requestAllowsTool('knowledge', limits, { action: 'search' }), true);
  assert.equal(requestAllowsTool('knowledge', policy(['knowledgeMemory']), { action: 'search' }), false); assert.equal(requestAllowsTool('knowledge', policy(['knowledgeMemory'])), false);
});

test('a reading that did not arrive leaves going online to the user; one that was never due does not', () => {
  const failed = { modes: { restrictions: 'model' }, ok: false, reason: 'TIMEOUT' };
  assert.deepEqual(interpretedLimits(failed), { networkUnconfirmed: true });
  for (const other of [null, { modes: { restrictions: 'model' }, ok: false, skipped: true }, { modes: { restrictions: 'shadow' }, ok: false }]) assert.deepEqual(interpretedLimits(other), {});
  const unconfirmed = initialTurnPolicy(text, [], failed);
  assert.deepEqual(blocked(unconfirmed), ['native_web_search'], 'only what cannot ask first is closed');
  assert.equal(requestAllowsTool('remote_media', unconfirmed), false);
  assert.equal(hostedToolAllowed('image_generation', unconfirmed), false); assert.equal(hostedToolAllowed('image_generation', {}), true);
  for (const [tool, args, expected] of [['web_search', {}, true], ['calculator', {}, false], [{ id: 'x', capability: 'network' }, {}, true], [{ id: 'x', capability: args => args.url ? ['readFiles', 'network'] : 'readFiles' }, { url: 'u' }, true], [{ id: 'x', capability: () => 'readFiles' }, {}, false], [{ id: 'image' }, { action: 'generate', engine: 'openai-api' }, true], [{ id: 'image' }, { action: 'generate' }, true], [{ id: 'image' }, { action: 'generate', engine: 'sdcpp' }, false], [{ id: 'image' }, { action: 'info' }, false]]) assert.equal(usesNetwork(tool, args), expected);
});

test('a plan and a goal respect limits that only the interpretation found', () => {
  const names = ['web_search', 'fetch_url', 'phone_use'], request = { text: 'latest news today', config: { search: { backend: 'http', endpoint: 'https://search.invalid' } }, capabilities: { executors: names, grants: names } };
  assert.equal(planRequest(request).route, 'http-search');
  const limited = planRequest({ ...request, interpretation: reading(['noSearch']) });
  assert.deepEqual([limited.route, limited.tools, limited.research, limited.network, limited.availableTools], ['none', [], undefined, { searchForbidden: true, fetchForbidden: false }, ['fetch_url', 'phone_use']]);
  assert.deepEqual(planRequest({ ...request, text: 'Open Google Maps', interpretation: reading(['operate_device']) }).availableTools, ['fetch_url', 'web_search']);
  assert.deepEqual(planRequest({ ...request, interpretation: reading([]) }), planRequest(request));
  const messages = [{ role: 'user', content: request.text }];
  const required = interpretation => goalCandidate(startGoal(request.text, 'g', messages, interpretation), { reply: 'x', tools: ['web_search'], research: true, context: { messages } }).evidenceRequired;
  assert.equal(required(null), true); assert.equal(required(reading(['noSearch'])), false);
});

test('the contract names cover every denial key', () => {
  for (const name of [...AGENT_LOOP_CONTRACT.capabilityElevation.booleanCapabilities, ...Object.keys(AGENT_LOOP_CONTRACT.interpretation.effectKinds)]) assert.ok(TURN_LIMITS.includes('deny_' + name));
  assert.equal(getRequestNetworkPolicy(text).fetchForbidden, false);
});
