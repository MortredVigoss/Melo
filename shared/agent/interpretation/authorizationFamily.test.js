import test from 'node:test';
import assert from 'node:assert/strict';
import { parseInterpretation, mayRequestEffect, requestsEffect } from './parse.js';
import { actionEvidence, planRequest } from '../search.js';
import { hostedToolAllowed, producesMedia } from '../retrieval/requestPolicy.js';
import { initialTurnPolicy } from '../turnAccess.js';

const text = 'mach das bitte für mich in der Karten App';
const reading = (effects, { message = text, modes = { authorization: 'model' }, ...fields } = {}) => ({ modes, text: message, ...parseInterpretation(JSON.stringify({ taskType: 'factual', risk: 'normal', restrictions: [],
  requestedEffects: effects.map(([kind, confidence = 0.95, medium = 'none', target = message]) => ({ kind, confidence, medium, target })), needsCurrentData: false, continuesPrevious: false, replyLanguage: 'de', refersToPreviousAttachment: false, linksToRead: [], ...fields }), { text: message }) });
const names = ['web_search', 'fetch_url', 'phone_use'];
const request = (message, interpretation, extra = {}) => ({ text: message, interpretation, config: { search: { backend: 'http', endpoint: 'https://search.invalid' } }, capabilities: { executors: names, grants: names }, ...extra });
const plan = (...args) => planRequest(request(...args));
const failed = { modes: { authorization: 'model' }, ok: false, reason: 'TIMEOUT' };

test('a proven request authorizes the device in any language; the rules alone no longer do', () => {
  assert.equal(plan(text, null).route, 'none');
  const asked = plan(text, reading([['operate_device']]));
  assert.deepEqual([asked.route, asked.suggestedRequiredTools, actionEvidence(asked).ok], ['phone', ['phone_use'], true]);
  const known = 'Open Google Maps';
  assert.equal(plan(known, null).route, 'phone');
  const denied = plan(known, reading([], { message: known }));
  assert.deepEqual([denied.route, denied.reason, denied.deviceUnconfirmed], ['none', 'device-not-requested', undefined]);
  assert.deepEqual([actionEvidence(denied).code, actionEvidence(denied).confirm], ['PHONE_NOT_REQUESTED', undefined]);
  assert.deepEqual(plan(known, reading([['operate_device']], { message: known, modes: { authorization: 'shadow' } })), plan(known, null), 'shadow changes nothing');
  assert.deepEqual(plan(known, { ...failed, skipped: true }), plan(known, null), 'no reading was due');
});

test('an unsure or missing reading asks the user first', () => {
  for (const [row, route] of [[plan(text, reading([['operate_device', 0.4]])), 'none'], [plan('Open Google Maps', failed), 'phone']]) assert.deepEqual([row.route, actionEvidence(row).ok, actionEvidence(row).code, actionEvidence(row).confirm], [route, false, 'PHONE_NOT_REQUESTED', true]);
  assert.equal(plan(text, failed).deviceUnconfirmed, true, 'the rules may miss a request, so the question does not depend on what they found');
  assert.equal(plan('do not use my phone', failed).deviceUnconfirmed, undefined, 'what is forbidden is not asked about');
  assert.equal(plan(text, reading([['operate_device', 0.95, 'none', 'words nobody wrote']])).deviceUnconfirmed, undefined);
});

test('what the rules read as forbidden stays forbidden', () => {
  for (const message of ['不要操作手机，帮我看看地图', 'do not use my phone, look at the map', 'do not go online and look at the map']) assert.notEqual(plan(message, reading([['operate_device']], { message })).route, 'phone', message);
  const quiet = '不要导航，帮我看看地图';
  assert.notEqual(plan(quiet, reading([['navigate']], { message: quiet })).route, 'phone');
});

test('guidance to a place that must be looked up waits for a source', () => {
  const both = { routing: 'model', authorization: 'model' };
  const looked = plan(text, reading([['navigate']], { modes: both, needsCurrentData: true }));
  assert.deepEqual([looked.route, looked.research, looked.suggestedDependencies], ['http-search', { depth: 'standard', navigate: true }, { phone_use: ['web_search'] }]);
  assert.equal(actionEvidence(looked).code, 'DESTINATION_UNVERIFIED'); assert.equal(actionEvidence(looked, ['https://example.com/a']).ok, true);
  assert.equal(plan(text, reading([['navigate']], { modes: both })).route, 'phone');
  const known = '推荐一家附近评分高的餐厅，然后导航', rules = plan(known, null);
  assert.equal(rules.research.navigate, true);
  const only = plan(known, reading([], { message: known }));
  assert.deepEqual([only.research.navigate, only.tools.includes('phone_use'), only.suggestedDependencies], [false, false, {}]); assert.doesNotMatch(only.instructions, /calling phone_use for navigation/);
});

test('a host without a phone, or one whose task screen was used, keeps its own way', () => {
  const desktop = { capabilities: { executors: ['web_search', 'bash'], grants: ['web_search', 'bash'] } };
  assert.equal(plan(text, reading([['operate_device']]), desktop).route, 'none');
  assert.equal(plan(text, reading([['operate_device']]), { capabilities: { executors: names, grants: ['web_search'] } }).reason, 'PHONE_UNAVAILABLE');
  const task = { capabilities: { executors: names, grants: names, deviceTask: true } };
  assert.deepEqual(plan('点设置', failed, task), plan('点设置', null, task));
  const atomic = plan(text, reading([['operate_device']]), { capabilities: { executors: ['phone_action'], grants: ['phone_action'] } });
  assert.deepEqual([atomic.route, atomic.tools], ['phone', ['phone_action']]);
});

test('media needs a proven request; everything else stays as it is', () => {
  const policy = effects => initialTurnPolicy(text, [], reading(effects));
  assert.equal(policy([]).mediaUnconfirmed, true); assert.equal(policy([['generate_media', 0.5, 'image']]).mediaUnconfirmed, true); assert.equal(policy([['generate_media', 0.95, 'image']]).mediaUnconfirmed, undefined);
  assert.equal(initialTurnPolicy(text, [], failed).mediaUnconfirmed, true); assert.equal(initialTurnPolicy(text).mediaUnconfirmed, undefined);
  assert.equal(hostedToolAllowed('image_generation', policy([])), false); assert.equal(hostedToolAllowed('native_web_search', policy([])), true);
  for (const [tool, args, expected] of [[{ id: 'image' }, { action: 'generate' }, true], [{ id: 'image' }, { action: 'process' }, false], [{ id: 'x', capability: 'generateMedia' }, {}, true], [{ id: 'x', capability: () => { throw new Error('x'); } }, {}, true], [{ id: 'web_search', capability: 'network' }, {}, false]]) assert.equal(producesMedia(tool, args), expected);
});

test('an effect is either asked for, possibly asked for, or neither', () => {
  const read = reading([['write', 0.9], ['delete', 0.2], ['edit', 0.95, 'none', 'words nobody wrote']]).value;
  assert.deepEqual(['write', 'delete', 'edit'].map(kind => [requestsEffect(read, kind), mayRequestEffect(read, kind)]), [[true, false], [false, true], [false, false]]);
  assert.deepEqual(reading([['generate_media', 0.9, 'image'], ['generate_media', 0.9, 'hologram']]).value.effects.map(row => row.medium), ['image', null]);
});
