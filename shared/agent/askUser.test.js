import test from 'node:test';
import assert from 'node:assert/strict';
import { choicesAsText, choicesField, draftWithOption, messageForModel, normalizeChoices, pickedOption } from './choices.js';
import { ASK_USER_DEFINITION, ASK_USER_NAME, askedQuestion, mayAsk, questionReply, resumedWork, suggestedNext, workRecord } from './askUser.js';
import { AGENT_LOOP_CONTRACT } from './loopContract.js';
import { evaluate } from './index.js';
import { settleOpenClaim } from './openClaim.js';

const LIMITS = AGENT_LOOP_CONTRACT.choices.limits;
const question = (extra = {}) => ({ kind: 'question', question: 'Which day?', options: [{ label: 'Saturday' }, { label: 'Sunday', detail: 'quieter', recommended: true }], ...extra });
const asked = extra => ({ role: 'assistant', content: 'Which day?', choices: question(extra) }), said = content => ({ role: 'user', content });

test('whatever wrote the field, only what can be shown and tapped is kept', () => {
  assert.deepEqual(normalizeChoices(question()).options, [{ label: 'Saturday' }, { label: 'Sunday', detail: 'quieter', recommended: true }], 'the order stays, as in the text');
  const crowded = normalizeChoices(question({ options: ['A', 'A', '', 'B', 'C', 'D', 'E', 'F', 'G'].map(label => ({ label, recommended: true, run: 'rm' })) }));
  assert.deepEqual(crowded.options, [{ label: 'A', recommended: true }, { label: 'B' }, { label: 'C' }, { label: 'D' }, { label: 'E' }, { label: 'F' }], 'no double, no empty and no unknown field, one recommendation');
  const long = normalizeChoices(question({ options: [{ label: `${'x'.repeat(LIMITS.labelChars - 1)}😀` }, { label: 'b' }] }));
  assert.equal(long.options[0].label, 'x'.repeat(LIMITS.labelChars - 1), 'no half character at the end');
  for (const bad of [null, 'Saturday', question({ options: [{ label: 'only' }] }), question({ question: ' ' }), { kind: 'next', options: [] }, { kind: 'later', options: question().options }]) assert.equal(normalizeChoices(bad), null);
  assert.deepEqual(choicesField({ role: 'user', choices: question() }), {}, 'the user offers no answers');
});

test('an answer is picked word for word; the model reads the rest and knows the order', () => {
  assert.equal(pickedOption(question(), ' Saturday ').label, 'Saturday');
  assert.equal(pickedOption(question(), 'Saturday, but late'), null);
  // The page shows no numbers: "2" may be the second answer or two of something. Only a reader can tell.
  for (const text of ['2', 'the second', 'Sunday + in the morning']) assert.equal(pickedOption(question(), text), null);
  assert.match(choicesAsText('Which day?', question()), /^Which day\?\n\n1\. Saturday\n2\. Sunday — quieter\n\n/);
  assert.doesNotMatch(choicesAsText('Which day?', question(), { spoken: true }), /\d/);
  assert.equal(choicesAsText('Done.', { kind: 'next', options: [{ label: 'More' }] }), 'Done.');
  assert.match(messageForModel('Which day?', question()), /1\. Saturday \| 2\. Sunday/);
  const { options } = question();
  assert.deepEqual([draftWithOption('', options[1], options), draftWithOption('Saturday + by train', options[1], options), draftWithOption('by train', options[0], options)], ['Sunday + ', 'Sunday + by train', 'Saturday + by train']);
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
  const written = '1. A\n2. B\n3. C', { ok, choices } = askedQuestion(plans, { written });
  assert.deepEqual([ok, choices.worked, choices.plans], [true, true, undefined]);
  // A model may forget to say that its answers are plans. They stand in its text all the same.
  assert.deepEqual([askedQuestion({ ...plans, plans: null }, { written }), askedQuestion({ ...plans, plans: null }, { written: 'One thing first.' }).choices.worked], [{ ok, choices }, undefined]);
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

const recipient = { questionId: 'm1', scope: 'current' };
const work = { messageId: recipient.questionId, scope: recipient.scope, at: '2026-12-26T00:00:00.000Z', effects: { successful: ['w:plan.md'], uncertain: ['c:1', 'c:1', 7] },
  calls: [{ id: 'w1', arguments: { path: 'plan.md', content: 'api_key="sk-abcdefghijklmnopqrstuvwxyz123456"' } }],
  observations: [{ type: 'tool', id: 'w1', name: 'file_write', effect: 'write', ok: true, executed: true, output: 'written' }, { type: 'tool', id: 'x', name: 'bash', effect: 'write', ok: false, executed: false },
    { type: 'source', url: 'https://a.example', reading: 'extracted', text: 'opens at nine' }, { type: 'source', url: 'https://b.example', reading: 'snippet', text: 'only a hit' }] };

test('what was done before the question comes back to the turn that answers it', () => {
  const record = JSON.parse(JSON.stringify(workRecord(work)));
  assert.deepEqual(record.steps.map(row => row.tool || row.page), ['file_write', 'https://a.example'], 'refused calls and mere search hits are no work');
  assert.doesNotMatch(JSON.stringify(record), /sk-abcdefghij/);
  assert.deepEqual(record.effects, { successful: ['w:plan.md'], uncertain: ['c:1'] });
  const resumed = resumedWork(record, recipient);
  assert.deepEqual([resumed.effects.successfulEffects, resumed.effects.continued, resumed.observations.map(row => row.type)], [['w:plan.md'], true, ['tool', 'source']]);
  assert.match(resumed.instructions, /opens at nine/);
  assert.equal(resumedWork({ ...record, version: 2, steps: [] }, recipient), null);
  assert.equal(resumedWork(workRecord({messageId:recipient.questionId, scope:recipient.scope}), recipient).instructions, null);
});

test('a record too long for the model loses old results before it loses that something was changed', () => {
  const read = index => ({ type: 'tool', id: `r${index}`, name: 'file_read', effect: 'read', ok: true, executed: true, output: 'z'.repeat(5000) });
  const record = workRecord({ messageId: recipient.questionId, scope: recipient.scope, observations: [{ type: 'tool', id: 'w', name: 'file_write', effect: 'write', ok: true, executed: true, output: 'written' }, ...Array.from({ length: 30 }, (_, index) => read(index))] });
  assert.ok(JSON.stringify(record.steps).length <= LIMITS.recordChars);
  const short = resumedWork(record, { ...recipient, maxChars: 900 });
  assert.ok(short.instructions.length < 900 + AGENT_LOOP_CONTRACT.choices.resumeInstruction.length + 10);
  assert.equal(short.observations[0].name, 'file_write');
  assert.equal(record.steps.at(-1).result.length, 5000, 'the newest result is whole');
});

test('the phones reach the same rules through the bridge', () => {
  const run = input => { const { value, error } = evaluate({ version: 1, op: 'askUser', ...input }); if (error) throw error; return value; };
  assert.equal(run({ action: 'definition', messages: [said('plan')] }).name, ASK_USER_NAME);
  assert.equal(run({ action: 'definition', messages: [asked(), said('a'), asked(), said('b')] }), null);
  const { choices } = run({ action: 'ask', arguments: { question: 'Which day?', options: question().options } });
  assert.match(run({ action: 'text', content: 'Which day?', choices }), /1\. Saturday/);
  assert.match(run({ action: 'resume', ...recipient, record: run({ action: 'record', work }) }).instructions, /opens at nine/);
  assert.throws(() => run({ action: 'other' }), row => row.code === 'UNKNOWN_OPERATION');
});

test('question identity and a bound scope are required at the shared host bridge', () => {
  const call = fields => evaluate({ version:1, op:'askUser', action:'resume', ...fields }).value;
  const record = workRecord({ ...work, scope: 'host:before' });
  const expected = { record, questionId: work.messageId, scope: 'host:before' };
  assert.equal(call({...expected,questionId:'another'}), null);
  assert.equal(call({record}), null);
  assert.match(call(expected).instructions, /opens at nine/);
  for(const changed of [{scope:'host:later'}, {scope:''}, {record:{...record,scope:undefined}}]) {
    const value=call({...expected,...changed});
    assert.equal(value.instructions,null);
    assert.deepEqual(value.observations,[]);
    assert.deepEqual(value.effects.uncertainEffects,['c:1']);
    assert.doesNotMatch(JSON.stringify(value),/opens at nine/);
  }
});

test('unanswered risks survive a question restart but only their flag may cross recipients', () => {
  const call = input => evaluate({ version:1, op:'goal', ...input }).value;
  const goalState = { highRisk: 'first draft', independentReview: { status: 'done', doubts: [{ statement: 'Only for original reader', problem: 'Verify this fact' }] } };
  const record = JSON.parse(JSON.stringify(workRecord({ ...work, goalState })));
  for (const scope of [recipient.scope, 'other']) {
    const prior = resumedWork(record, { ...recipient, scope });
    const start = call({ action:'start', goal:'Continue' });
    const state = call({ action:'inheritRisk', state:start, member:prior.risk });
    const checking = call({ action:'candidate', state, candidate:{ reply:'Next draft' } });
    assert.equal(checking.phase, 'checking');
    const request = call({action:'request',state:checking});
    assert.equal(JSON.stringify(request).includes('Verify this fact'), scope === recipient.scope);
    assert.equal(JSON.stringify(request).includes('Only for original reader'), scope === recipient.scope);
    assert.equal(call({action:'review',state:checking,response:'{"decision":"pass"}'}).reason, 'INDEPENDENT_REVIEW_PASSED');
  }
});
