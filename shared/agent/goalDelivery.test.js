import test from 'node:test';
import assert from 'node:assert/strict';
import { startGoal, goalCandidate, reviewGoal, stopGoal, goalReply, goalOperation, goalSnapshot, goalDelivery } from './goal.js';
import { completionResult } from './completion.js';
import { RUNTIME_MESSAGES, runtimeMessage } from './runtimeMessages.js';
import { createCoreTurn } from '../../src/runtime/sharedAgentCore.js';

const confirmed = 'Prahran Saturday 5 December: rain chance 25%.';
const unsupported = 'Prahran Monday 7 December: rain chance 5%, 17°C at 5 pm. Tennis is suitable.';
const observations = [{ id: 'bom', type: 'source', name: 'open_url', url: 'https://fixture.invalid/forecast', reading: 'extracted', ok: true, executed: true,
  text: `${confirmed}\nSunday 6 December\nMonday 7 December` }];
const candidate = (reply = unsupported, state = startGoal('Check the Prahran forecast for Monday 7 December.')) => goalCandidate(state, { reply, observations, tools: ['open_url'], research: true });
const verdict = (extra = {}) => JSON.stringify({ decision: 'partial', reasonType: 'unavailable', reason: 'Monday forecast values were not returned.', nextStep: '',
  requirements: [{ text: 'Monday forecast', kind: 'external_fact', status: 'missing', evidenceIds: [] }], ...extra });

test('a rejected forecast is removed, not retained after a disclaimer', () => {
  const state = reviewGoal(candidate(), verdict(), observations);
  const reply = goalOperation({ action: 'reply', state, reply: unsupported, locale: 'en', observations });
  assert.match(reply, /incomplete/);
  assert.match(reply, /Monday forecast/);
  assert.doesNotMatch(reply, /5%|17°C|Tennis is suitable/);
  assert.equal(goalReply(state, reply, 'en', observations), reply, 'the final persistence guard is idempotent');
  assert.equal(state.candidate, unsupported, 'the rejected draft remains available in the private trace');
});

test('unavailable, invalid, pending and reused correction-limit checks never publish the rejected draft', () => {
  const original = candidate();
  const states = [original, stopGoal(original), stopGoal(original, 'GOAL_CHECK_BUDGET'),
    reviewGoal(original, 'not json', observations), reviewGoal(original, '{}', observations),
    reviewGoal(original, verdict({ decision: 'complete', requirements: [{ text: 'forecast', kind: 'external_fact', status: 'met', evidenceIds: ['invented'] }] }), observations)];
  let reused = reviewGoal(original, verdict({ decision: 'continue', reasonType: 'lookup_missing', nextStep: 'Read the Monday forecast values.' }), observations);
  reused = candidate(unsupported, reused);
  assert.equal(reused.reviewReused, true);
  reused = candidate(unsupported, reused);
  assert.equal(reused.reason, 'GOAL_CORRECTION_LIMIT');
  assert.equal(reused.reviewReused, true);
  states.push(reused);
  for (const state of states) {
    const reply = goalReply(state, unsupported, 'en', observations);
    assert.ok(reply.trim(), state.reason);
    assert.doesNotMatch(reply, /5%|17°C|Tennis is suitable/, state.reason);
  }
});

test('complete and deliver retain their exact answer; a host stop with no candidate stays unchanged', () => {
  for (const decision of ['complete', 'deliver']) {
    const state = { ...startGoal('Explain rain'), phase: 'finished', decision };
    assert.equal(goalReply(state, 'Exact **answer**.\n[UNCERTAIN: one claim]', 'en'), 'Exact **answer**.\n[UNCERTAIN: one claim]');
  }
  assert.equal(goalReply(startGoal('Read my file'), 'Stopped by the user.', 'en'), 'Stopped by the user.');
});

const supportedVerdict = (passage = {}, extra = {}) => verdict({ requirements: [
  { text: 'Saturday forecast', kind: 'external_fact', status: 'met', evidenceIds: ['bom'] },
  { text: 'Monday forecast', kind: 'external_fact', status: 'missing', evidenceIds: [] },
], supportedPassages: [{ text: confirmed, evidenceId: 'bom', evidenceQuote: confirmed, ...passage }], ...extra });

test('partial delivery retains only explicitly supported whole candidate passages from successful source reads', () => {
  const draft = `${confirmed}\n\n${unsupported}`;
  const state = reviewGoal(candidate(draft), supportedVerdict(), observations);
  const reply = goalReply(state, draft, 'en', observations);
  assert.match(reply, /Saturday 5 December: rain chance 25%/);
  assert.doesNotMatch(reply, /Monday 7 December: rain chance 5%|17°C|Tennis is suitable/);
  assert.match(reply, /Monday forecast/);
  assert.equal('supportedPassages' in goalSnapshot(state), false, 'quoted source text does not duplicate into completion receipts');
  const lostSource = observations.map(row => ({ ...row, text: 'Page no longer available.' }));
  assert.doesNotMatch(goalReply(state, draft, 'en', lostSource), /Saturday 5 December/, 'the final boundary revalidates actual evidence');
  assert.doesNotMatch(goalReply(stopGoal(state), draft, 'en', observations), /Saturday 5 December/, 'an unavailable later review cannot use stale supported passages');
});

test('invented or partial quotes, provider prose and private tool bodies cannot become safe passages', () => {
  const draft = `${confirmed}\n\n${unsupported}`;
  for (const passage of [
    { evidenceId: 'invented' }, { evidenceQuote: 'Invented source quote.' },
    { text: 'rain chance 25%.', evidenceQuote: 'rain chance 25%.' },
    { text: unsupported, evidenceQuote: unsupported },
  ]) {
    const state = reviewGoal(candidate(draft), supportedVerdict(passage), observations);
    assert.doesNotMatch(goalReply(state, draft, 'en', observations), /Saturday 5 December|17°C/, JSON.stringify(passage));
  }
  for (const change of [
    { type: 'tool', name: 'calendar_list_events' }, { reading: 'provider' }, { ok: false }, { executed: false },
    { url: 'file:///private/calendar.json' }, { url: 'https://user:secret@fixture.invalid/' },
  ]) {
    const rows = observations.map(row => ({ ...row, ...change }));
    const state = reviewGoal(candidate(draft), supportedVerdict(), rows);
    assert.doesNotMatch(goalReply(state, draft, 'en', rows), /Saturday 5 December|17°C|secret/, JSON.stringify(change));
  }
});

test('needs_user reports the actual clarification or permission gap without false successful actions', () => {
  for (const [reasonType, reason] of [['ambiguity', 'Which of the two same-name events should I use?'], ['permission', 'Permission to send the confirmation email is still required.']]) {
    const draft = 'I sent the email and booked the court.';
    const state = reviewGoal(candidate(draft), verdict({ decision: 'needs_user', reasonType, reason }), observations);
    const reply = goalReply(state, draft, 'en', observations);
    assert.match(reply, reasonType === 'permission' ? /permission/ : /input/);
    assert.ok(reply.includes(reason));
    assert.doesNotMatch(reply, /I sent|booked the court/);
  }
});

test('the Node adapter and all five reply locales use the shared safe delivery contract', () => {
  const core = createCoreTurn({ goal: 'Check Monday weather.', allowedTools: ['open_url'] });
  core.candidate(unsupported, { research: true });
  core.stopReview();
  for (const locale of ['zh', 'en', 'ja', 'ko', 'es']) {
    const reply = core.goalReply(unsupported, locale);
    assert.equal(reply, runtimeMessage('deliveryCheckFailed', locale));
    assert.doesNotMatch(reply, /17°C/);
    for (const key of ['deliveryPartial', 'deliveryCheckFailed', 'deliveryConfirmed', 'deliveryInput', 'deliveryPermission', 'deliveryClaimGap']) {
      assert.ok(RUNTIME_MESSAGES[key][locale]?.trim(), `${key}: ${locale}`);
    }
  }
});

test('a complete goal with an unverified flagged claim becomes partial in both text and receipt', () => {
  const draft = `${unsupported}\n[UNCERTAIN: Monday rain chance 5%]`;
  const pending = goalCandidate(startGoal('Check Monday weather.'), { reply: draft, observations, tools: ['open_url'], uncertainClaim: 'Monday rain chance 5%' });
  const state = reviewGoal(pending, verdict({ decision: 'complete', reasonType: 'fulfilled', requirements: [
    { text: 'Forecast page read', kind: 'external_fact', status: 'met', evidenceIds: ['bom'] },
  ], claim: { verdict: 'UNVERIFIED' } }), observations);
  assert.equal(state.decision, 'partial');
  assert.equal(state.reason, 'GOAL_CLAIM_UNVERIFIED');
  assert.equal(state.requirements[0].status, 'met');
  assert.equal(state.requirements.at(-1).status, 'missing');
  const reply = goalReply(state, draft, 'en', observations);
  assert.doesNotMatch(reply, /5%|17°C|Tennis is suitable/);
  assert.match(reply, /unverified/);
  assert.equal(completionResult({ goal: state.original, reply, observations, task: goalSnapshot(state) }).outcome, 'partial');
  assert.deepEqual(stopGoal(state, 'GOAL_CLAIM_UNVERIFIED').requirements, state.requirements, 'repeated final boundaries do not duplicate the claim gap');
});

test('an amendment that was read adds to the reading of the goal; one that was not leaves the whole goal to the rules', () => {
  const modes = { routing: 'model', restrictions: 'model', authorization: 'model', delivery: 'model' };
  const read = (text, { needsCurrentData = false, kinds = [], limits = [] } = {}) => ({ modes, ok: true, text, value: { needsCurrentData, effectsComplete: true,
    effects: kinds.map(kind => ({ kind, verified: true, confidence: 1, current: true, denied: false })), restrictions: { sources: limits.map(limit => ({ limit, source: 'message' })) } } });
  const start = startGoal('first', '', [], read('first', { kinds: ['write'] }));
  assert.deepEqual(goalDelivery(start).kinds, ['write']);
  const amended = goalOperation({ action: 'amend', state: start, amendment: ' second ', interpretation: read('second', { needsCurrentData: true, kinds: ['delete'], limits: ['noSearch'] }) });
  assert.deepEqual([goalDelivery(amended).kinds, amended.lookupRequired, amended.limits.searchForbidden], [['write', 'delete'], true, true]);
  assert.equal(goalDelivery(goalOperation({ action: 'amend', state: amended, amendment: 'third' })), null);
  const other = goalOperation({ action: 'amend', state: start, amendment: 'second', interpretation: read('something else', { limits: ['noTools'] }) });
  assert.deepEqual([goalDelivery(other), other.limits?.toolsForbidden], [null, undefined], 'a reading counts for its own words only');
});
