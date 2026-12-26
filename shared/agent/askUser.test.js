import test from 'node:test';
import assert from 'node:assert/strict';
import { choicesAsText, choicesField, draftWithNumber, messageForModel, normalizeChoices, pickedOption } from './choices.js';
import { ASK_USER_DEFINITION, ASK_USER_NAME, askedQuestion, mayAsk, questionReply, resumedWork, suggestedNext, workRecord } from './askUser.js';
import { AGENT_LOOP_CONTRACT } from './loopContract.js';
import { evaluate } from './index.js';
import { settleOpenClaim } from './openClaim.js';

const LIMITS = AGENT_LOOP_CONTRACT.choices.limits;
const question = (extra = {}) => ({ kind: 'question', question: 'Which day?', options: [{ label: 'Saturday' }, { label: 'Sunday', detail: 'quieter', recommended: true }], ...extra });
const asked = extra => ({ role: 'assistant', content: 'Which day?', choices: question(extra) }), said = content => ({ role: 'user', content });

test('whatever wrote the field, only what can be shown and tapped is kept', () => {
  assert.deepEqual(normalizeChoices(question()).options, [{ label: 'Saturday' }, { label: 'Sunday', detail: 'quieter', recommended: true }], 'the order stays, so the numbers are those of the text');
  const crowded = normalizeChoices(question({ options: ['A', 'A', '', 'B', 'C', 'D', 'E', 'F', 'G'].map(label => ({ label, recommended: true, run: 'rm' })) }));
  assert.deepEqual(crowded.options, [{ label: 'A', recommended: true }, { label: 'B' }, { label: 'C' }, { label: 'D' }, { label: 'E' }, { label: 'F' }], 'no double, no empty and no unknown field, one recommendation');
  const long = normalizeChoices(question({ options: [{ label: `${'x'.repeat(LIMITS.labelChars - 1)}😀` }, { label: 'b' }] }));
  assert.equal(long.options[0].label, 'x'.repeat(LIMITS.labelChars - 1), 'no half character at the end');
  for (const bad of [null, 'Saturday', question({ options: [{ label: 'only' }] }), question({ question: ' ' }), { kind: 'next', options: [] }, { kind: 'later', options: question().options }]) assert.equal(normalizeChoices(bad), null);
  assert.deepEqual(choicesField({ role: 'user', choices: question() }), {}, 'the user offers no answers');
});

test('an answer is picked word for word or by its number alone; the model reads the rest with the same numbers', () => {
  assert.equal(pickedOption(question(), ' Saturday ').label, 'Saturday');
  assert.equal(pickedOption(question(), 'Saturday, but late'), null);
  assert.equal(pickedOption(question(), '2').label, 'Sunday');
  for (const text of ['0', '3', '12', '2 + in the morning']) assert.equal(pickedOption(question(), text), null);
  assert.match(choicesAsText('Which day?', question()), /^Which day\?\n\n1\. Saturday\n2\. Sunday — quieter\n\n/);
  assert.doesNotMatch(choicesAsText('Which day?', question(), { spoken: true }), /\d/);
  assert.equal(choicesAsText('Done.', { kind: 'next', options: [{ label: 'More' }] }), 'Done.');
  assert.match(messageForModel('Which day?', question()), /1\. Saturday \| 2\. Sunday/);
  const { options } = question();
  assert.deepEqual([draftWithNumber('', 2, options), draftWithNumber('1 + by train', 2, options), draftWithNumber('by train', 1, options)], ['2 + ', '2 + by train', '1 + by train']);
});

test('a question needs its answers, and two in a row without work are enough', () => {
  assert.equal(askedQuestion({ question: 'Which?', options: [{ label: 'one' }] }).ok, false);
  assert.equal(askedQuestion({ options: question().options }).ok, false);
  assert.equal(askedQuestion({ question: 'Which day?', options: question().options }, { worked: true }).choices.worked, true);
  assert.equal(mayAsk([said('plan'), asked(), said('Sunday')]), true);
  assert.equal(mayAsk([said('plan'), asked(), said('Sunday'), asked(), said('Saturday')]), false);
  assert.equal(mayAsk([said('plan'), asked(), said('Sunday'), asked({ worked: true }), said('Saturday')]), true);
  assert.equal(mayAsk([said('plan'), asked(), said('Sunday'), { role: 'assistant', content: 'Done.' }, said('more'), asked(), said('x')]), true);
  assert.deepEqual([mayAsk([said('plan')], { inputTokens: LIMITS.minInputTokens }), mayAsk([said('plan')], { inputTokens: 16000 })], [true, false], 'a small window keeps its room for the conversation');
  assert.equal(questionReply('Two trains fit.', question()), 'Two trains fit.\n\nWhich day?');
  assert.equal(questionReply('Two trains fit. Which day?', question()), 'Two trains fit. Which day?');
});

test('plans the user asked for have to be written out, and offering them is work', () => {
  const plans = { question: 'Which plan?', options: ['A', 'B', 'C'].map(label => ({ label })), plans: true };
  assert.match(askedQuestion(plans).output, /not written out/);
  const { ok, choices, plans: planned } = askedQuestion(plans, { written: '1. A\n2. B\n3. C' });
  assert.deepEqual([ok, planned, choices.worked, choices.plans], [true, true, true, undefined]);
  const again = { role: 'assistant', content: '', choices };
  assert.equal(mayAsk([said('plans'), again, said('others'), again, said('others')]), true, 'asked for plans again, Melo may offer them again');
  assert.equal(askedQuestion({ question: 'Which?', options: Array.from({ length: LIMITS.maxOptions + 1 }, (_, index) => ({ label: `${index}` })) }).ok, false, 'none is dropped silently');
  assert.ok(ASK_USER_DEFINITION.description.length <= 1024, 'providers refuse a longer one');
});

test('suggestions come from the last line of a finished ordinary answer and never show in it', () => {
  const reply = 'Here is the plan.\n[NEXT: Make it shorter | Add prices | A | B]', labels = row => row?.options.map(option => option.label);
  assert.equal(settleOpenClaim(reply).text, 'Here is the plan.');
  assert.deepEqual(labels(suggestedNext(reply, { outcome: 'completed' })), ['Make it shorter', 'Add prices', 'A']);
  for (const outcome of ['partial', 'failed', 'needs_user', '']) assert.equal(suggestedNext(reply, { outcome }), null);
  for (const state of [{ urgent: true }, { highRisk: true }, { openClaim: { kind: 'uncertain' } }, { unperformed: true }]) assert.equal(suggestedNext(reply, { state, outcome: 'completed' }), null);
  assert.equal(suggestedNext('Here is the plan.', { outcome: 'completed' }), null);
});

const work = { messageId: 'm1', at: '2026-12-26T00:00:00.000Z', limits: { fetchForbidden: true, networkUnconfirmed: true, unknown: true }, effects: { successful: ['w:plan.md'], uncertain: ['c:1', 'c:1', 7] },
  calls: [{ id: 'w1', arguments: { path: 'plan.md', content: 'api_key="sk-abcdefghijklmnopqrstuvwxyz123456"' } }],
  observations: [{ type: 'tool', id: 'w1', name: 'file_write', effect: 'write', ok: true, executed: true, output: 'written' }, { type: 'tool', id: 'x', name: 'bash', effect: 'write', ok: false, executed: false },
    { type: 'source', url: 'https://a.example', reading: 'extracted', text: 'opens at nine' }, { type: 'source', url: 'https://b.example', reading: 'snippet', text: 'only a hit' }] };

test('what was done before the question comes back to the turn that answers it', () => {
  const record = JSON.parse(JSON.stringify(workRecord(work)));
  assert.deepEqual(record.steps.map(row => row.tool || row.page), ['file_write', 'https://a.example'], 'refused calls and mere search hits are no work');
  assert.doesNotMatch(JSON.stringify(record), /sk-abcdefghij/);
  assert.deepEqual([record.limits, record.effects], [['fetchForbidden'], { successful: ['w:plan.md'], uncertain: ['c:1'] }]);
  const tapped = resumedWork(record, { choices: question(), text: 'Saturday' }), typed = resumedWork(record, { choices: question(), text: 'Saturday, and you may go online' });
  assert.deepEqual([tapped.limits, typed.limits], [{ fetchForbidden: true }, {}], 'a tapped answer lifts no limit; a written one is read');
  assert.deepEqual([tapped.effects.successfulEffects, tapped.effects.continued, tapped.observations.map(row => row.type)], [['w:plan.md'], true, ['tool', 'source']]);
  assert.match(tapped.instructions, /opens at nine/);
  assert.equal(resumedWork({ version: 2, steps: [] }), null);
  assert.equal(resumedWork(workRecord({}), { choices: question(), text: 'Sunday' }).instructions, null);
});

test('a record too long for the model loses old results before it loses that something was changed', () => {
  const read = index => ({ type: 'tool', id: `r${index}`, name: 'file_read', effect: 'read', ok: true, executed: true, output: 'z'.repeat(5000) });
  const record = workRecord({ observations: [{ type: 'tool', id: 'w', name: 'file_write', effect: 'write', ok: true, executed: true, output: 'written' }, ...Array.from({ length: 30 }, (_, index) => read(index))] });
  assert.ok(JSON.stringify(record.steps).length <= LIMITS.recordChars);
  const short = resumedWork(record, { maxChars: 900 });
  assert.ok(short.instructions.length < 900 + AGENT_LOOP_CONTRACT.choices.resumeInstruction.length + 10);
  assert.equal(short.observations[0].name, 'file_write');
  assert.equal(record.steps.at(-1).result.length, 5000, 'the newest result is whole');
});

test('the phones reach the same rules through the bridge', () => {
  const run = input => { const { value, error } = evaluate({ version: 1, op: 'askUser', ...input }); if (error) throw error; return value; };
  assert.equal(run({ action: 'definition', messages: [said('plan')] }).name, ASK_USER_NAME);
  assert.equal(run({ action: 'definition', messages: [asked(), said('a'), asked(), said('b')] }), null);
  const { choices } = run({ action: 'ask', arguments: { question: 'Which day?', options: question().options } });
  assert.equal(run({ action: 'resume', record: run({ action: 'record', work }), choices, text: 'Sunday' }).picked, true);
  assert.throws(() => run({ action: 'other' }), row => row.code === 'UNKNOWN_OPERATION');
});
