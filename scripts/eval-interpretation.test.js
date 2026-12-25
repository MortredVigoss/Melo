import test from 'node:test';
import assert from 'node:assert/strict';
import { interpretationInput } from '../shared/agent/interpretation/request.js';
import { DATASETS, expectations, gates, loadCases, MEASURED, paced, readByRules, readReply, readTurns, score } from './eval-interpretation.mjs';
import { evaluateSkills, memoryReply, memorySample, scoreMemory, skillSample } from './eval-local-families.mjs';

// A reply that says exactly what the label says, quoting the whole message.
function labelledReply({ text, previous, expect }) {
  const { message, proof } = interpretationInput({ text, messages: [...(previous || []), text].map(content => ({ role: 'user', content })) });
  const yes = family => MEASURED[family].filter(field => expect[family + '.' + field] === true);
  const effect = { operateDevice: 'operate_device', generateMedia: 'generate_media' };
  return JSON.stringify({ taskType: expect['intent.taskType'] || 'factual', risk: expect['intent.risk'] || 'normal', replyLanguage: expect['intent.replyLanguage'] || 'und',
    restrictions: yes('restrictions').map(limit => ({ limit, quote: message, standing: false })),
    requestedEffects: [...yes('authorization'), ...yes('delivery')].map(field => ({ kind: effect[field] || field, target: proof.message, medium: 'none', revises: false, confidence: 1 })),
    needsCurrentData: expect['routing.needsCurrentData'] === true, continuesPrevious: expect['continuation.continuesPrevious'] === true,
    refersToPreviousAttachment: expect['continuation.refersToPreviousAttachment'] === true, linksToRead: [] });
}

test('every label can be reached through the same parsing a real reply goes through', async () => {
  const rows = await loadCases();
  assert.equal(new Set(rows.map(row => JSON.stringify([row.text, row.previous, row.hasInputImage, row.hasPreviousImage]))).size, rows.length, 'no sentence counts twice');
  for (const row of rows) {
    const answer = readReply(row, labelledReply(row));
    for (const [field, expected] of Object.entries(row.expect)) assert.equal(answer[field], expected, row.text + ' ' + field);
  }
});

test('a case states what is true and what is open; the rest is checked to be false', () => {
  const expect = expectations({ taskType: 'factual', risk: 'normal', yes: ['contextOnly', 'write'], unsure: ['edit'] });
  assert.deepEqual([expect['intent.taskType'], expect['restrictions.contextOnly'], expect['restrictions.noNetwork'], expect['restrictions.noSearch'], expect['restrictions.noTools'], expect['delivery.write'], expect['delivery.move']], ['factual', true, true, true, false, true, false]);
  assert.equal('delivery.edit' in expect, false); assert.equal('intent.replyLanguage' in expect, false);
  assert.throws(() => expectations({ yes: ['noSuchField'] }), /Unknown field/);
});

test('a family is ready only when it meets the condition for its kind of mistake', () => {
  const names = Object.entries(MEASURED).flatMap(([family, fields]) => fields.map(field => family + '.' + field));
  const positive = value => Object.fromEntries(names.map(name => [name, value]));
  const rows = Array.from({ length: 40 }, (_, index) => ({ text: String(index), expect: positive(index < 20) }));
  const judge = change => gates([score(rows, rows.map((row, index) => ({ ...row.expect, ...change(index, row.expect) })))]);
  const ready = result => Object.keys(result).filter(family => result[family]);
  assert.deepEqual(ready(judge(() => ({}))), Object.keys(MEASURED));
  assert.equal(judge(index => index === 0 ? { 'restrictions.noTools': false } : {}).restrictions, false, 'one missed limit in twenty');
  assert.equal(judge(index => index === 39 ? { 'restrictions.noTools': true } : {}).restrictions, true, 'one extra limit');
  assert.equal(judge(() => ({ 'restrictions.noTools': true })).restrictions, false, 'forbidding everything');
  assert.equal(judge(index => index === 39 ? { 'authorization.generateMedia': true } : {}).authorization, false, 'one invented authorization');
  assert.equal(judge(index => index < 3 ? { 'authorization.generateMedia': false } : {}).authorization, true, 'a missed one only asks');
  assert.equal(judge(() => ({ 'authorization.generateMedia': false })).authorization, false, 'reporting nothing');
  assert.equal(judge(index => index < 3 ? { 'continuation.continuesPrevious': false } : {}).continuation, false, 'three of twenty not found');
  const rare = Array.from({ length: 200 }, (_, index) => ({ text: String(index), expect: positive(index < 8) }));
  assert.equal(gates([score(rare, rare.map(row => ({ ...row.expect, 'routing.needsCurrentData': false })))]).routing, false, 'finding nothing is right for most sentences and still not ready');
  const weak = score(rows, rows.map(() => positive(false))), strong = score(rows, rows.map(row => row.expect));
  assert.deepEqual(ready(gates([strong, weak])), [], 'a good dataset does not hide a bad one');
  // Neither a field without cases nor one with a single kind of answer says anything.
  const only = keep => { const some = rows.filter(keep); return gates([score(some, some.map(row => row.expect))]); };
  assert.deepEqual(ready(only((_, index) => index < 20)), ['intent']);
  const partial = rows.map(row => ({ ...row, expect: { ...row.expect } })); partial.forEach(row => { delete row.expect['continuation.refersToPreviousAttachment']; });
  assert.equal(gates([score(partial, partial.map(row => row.expect))]).continuation, false);
  assert.deepEqual(readReply(rows[0], 'not json'), {}, 'an unreadable reply misses every expectation');
});

test('a case without a usable reply is read by the rules and named', async () => {
  const rows = (await loadCases()).slice(0, 3), good = labelledReply(rows[0]);
  const { answers, unanswered } = readTurns(rows, [good, '', 'not json']);
  assert.deepEqual(unanswered, [1, 2]);
  assert.deepEqual(answers, [readReply(rows[0], good), readByRules(rows[1]), readByRules(rows[2])]);
});

test('requests are spaced out, and only one refused for its rate is sent again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  // Time passes one millisecond at a time, and only here. A timer of nothing takes one.
  const pass = async ms => { for (let step = 0; step <= ms; step += 1) { await new Promise(setImmediate); if (step < ms) t.mock.timers.tick(1); } };
  const send = paced({ gapMs: 20, waitMs: 40, attempts: 2 });
  let sent = [];
  for (const _ of [1, 2, 3]) send(async () => { sent.push(Date.now()); });
  await pass(100);
  assert.deepEqual(sent, [1, 20, 40], 'three requests have two gaps between them');
  const failing = async (message, ms) => {
    const at = Date.now(); sent = [];
    const outcome = assert.rejects(send(async () => { sent.push(Date.now() - at); throw new Error(message); }), new RegExp(message));
    await pass(ms); await outcome;
    return sent;
  };
  assert.deepEqual(await failing('429 Too Many Requests', 100), [1, 41], 'sent once more, after the wait');
  assert.deepEqual(await failing('timed out', 100), [1]);
});

test('the saved cases can show every family ready, and the current rules reach none', async () => {
  const sets = await Promise.all(DATASETS.map(path => loadCases([path])));
  assert.ok(Object.values(gates(sets.map(rows => score(rows, rows.map(row => row.expect))))).every(Boolean));
  assert.ok(Object.values(gates(sets.map(rows => score(rows, rows.map(readByRules))))).every(ok => !ok));
  // A limit is the dangerous one to miss, so each has enough sentences of its own.
  const fields = score(sets[0], sets[0].map(row => row.expect));
  for (const field of MEASURED.restrictions) assert.ok(fields['restrictions.' + field].positives >= 20, field);
});

test('memory counts as read only with the right attribute, value and status, and nothing invented', async () => {
  const rows = await memorySample();
  const reply = (row, change = {}) => JSON.stringify(row.expect.map(fact => ({ fact: fact.attribute + ' ' + fact.value[0], category: 'identity', sourceMessageId: 'u3', attribute: fact.attribute, value: fact.value[0], status: fact.status, ...change })));
  assert.deepEqual([(await scoreMemory(rows.map(row => reply(row)))).misses, (await scoreMemory(rows.map(row => reply(row)))).ready], [[], true]);
  const some = rows.findIndex(row => row.expect.length === 1), none = rows.findIndex(row => !row.expect.length);
  for (const [index, wrong] of [[some, '[]'], [some, 'no list'], [some, reply(rows[some], { value: 'x' })], [some, reply(rows[some], { status: 'historical' })], [none, reply(rows[some])]]) {
    assert.deepEqual((await scoreMemory(rows.map((row, at) => at === index ? wrong : reply(row)))).misses, [index]);
  }
  assert.equal((await scoreMemory([])).ready, false, 'no reply is no success');
  assert.equal(await memoryReply(rows[some], { authMode: 'api-key' }, async () => reply(rows[some])), reply(rows[some]));
});

test('skills are measured only with the language model that ships with the app', async () => {
  const { catalog, cases } = await skillSample();
  for (const row of cases) assert.ok(row.expect === null || catalog.some(skill => skill.id === row.expect), row.text);
  assert.equal(await evaluateSkills({ isAvailable: async () => false }), null);
  // One axis per skill, and one more for a request that belongs to none.
  const axis = text => { const at = catalog.findIndex(skill => text.startsWith(skill.name + '. ')); const id = at >= 0 ? catalog[at].id : cases.find(row => row.text === text)?.expect; return catalog.findIndex(skill => skill.id === id); };
  const provider = change => ({ isAvailable: async () => true, modelId: 'fixture-' + Math.random(), embed: async text => { const vector = new Float32Array(catalog.length + 1); vector[(change?.(text) ?? axis(text) + catalog.length + 1) % (catalog.length + 1)] = 1; return vector; } });
  assert.deepEqual([(await evaluateSkills(provider())).accuracy, (await evaluateSkills(provider(() => 0))).ready], [1, false]);
});
