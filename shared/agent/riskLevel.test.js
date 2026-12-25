import test from 'node:test';
import assert from 'node:assert/strict';
import { topicRisk, RISK_REVIEW_RULES } from './riskLevel.js';
import { classifyLocalRequest, classifyRisk } from './retrieval/intentRouter.js';
import { goalCandidate, goalReviewRequest, goalSnapshot, reviewGoal, startGoal } from './goal.js';
import { evaluate } from './index.js';

const user = (content, metadata) => ({ role: 'user', content, ...(metadata ? { metadata } : {}) }), bot = content => ({ role: 'assistant', content });
const SERIOUS = '这个药一天要吃几次', FOLLOW = '那如果忘了吃一次呢', OTHER = '帮我推荐几本适合周末读的科幻小说', BACK = '回到刚才说的一天吃几次，饭前还是饭后';
const talk = [user(SERIOUS), bot('一天两次，早晚各一次。')];

test('inside one topic the risk holds, a new topic starts again and a return brings it back', () => {
  assert.equal(classifyRisk(FOLLOW), 'normal', 'the words of the follow-up show nothing');
  assert.equal(topicRisk(FOLLOW, [...talk, user(FOLLOW)]), 'high');
  assert.equal(topicRisk(FOLLOW, talk), 'high', 'a host may leave the message itself out');
  assert.equal(topicRisk(SERIOUS, [user(SERIOUS)]), 'normal', 'what a message shows by itself is judged by its own words, not here');
  const moved = [...talk, user(FOLLOW), bot('想起来就补。'), user(OTHER)];
  assert.equal(topicRisk(OTHER, moved), 'before', 'only new words tell that this is another matter');
  assert.equal(topicRisk('再推荐两本', [...moved, bot('可以看看《基地》。'), user('再推荐两本')]), 'normal', 'the new topic stays normal');
  assert.equal(topicRisk(BACK, [...moved, bot('可以看看《基地》。'), user(BACK)]), 'high');
});

test('what came out while a message was answered counts for the topic, whatever its words were', () => {
  const quiet = '这两天总是没精神，帮我看看怎么回事', next = '那我明天还能去跑步吗';
  assert.equal(topicRisk(next, [user(quiet), bot('先说说情况。'), user(next)]), 'normal');
  assert.equal(topicRisk(next, [user(quiet, { risk: 'high' }), bot('先说说情况。'), user(next)]), 'high');
  assert.equal(topicRisk(OTHER, [user(quiet, { risk: 'high' }), bot('先说说情况。'), user(OTHER)]), 'before');
  assert.equal(topicRisk(quiet, [user(quiet, { risk: 'high' })]), 'high', 'the same message sent again keeps it');
  assert.equal(topicRisk(next, [{ role: 'user', content: [{ type: 'text', text: SERIOUS }] }, user(next)]), 'high', 'content in parts is read too');
  for (const messages of [undefined, null, [], [bot('你好')], [null, {}]]) assert.equal(topicRisk(quiet, messages), 'normal');
});

test('a classification names a risk that only the topic shows, on every host', () => {
  const messages = [...talk, user(FOLLOW)];
  assert.deepEqual(classifyLocalRequest(FOLLOW, { contextMessages: messages }), { taskType: 'factual', riskLevel: 'high', requiresVerification: true, riskFromTopic: true });
  assert.deepEqual(classifyLocalRequest(FOLLOW), { taskType: 'factual', riskLevel: 'normal', requiresVerification: true });
  assert.deepEqual(classifyLocalRequest(OTHER, { contextMessages: [...messages, user(OTHER)] }), { taskType: 'factual', riskLevel: 'normal', requiresVerification: true, riskBefore: true });
  assert.equal('riskFromTopic' in classifyLocalRequest(SERIOUS, { contextMessages: messages }), false);
  assert.equal(evaluate({ version: 1, op: 'intent', text: FOLLOW, messages: messages.map(({ role, content }) => ({ role, content })) }).value.riskLevel, 'high');
});

test('a completion check judges the risk only for a host that asks, and only upwards', () => {
  const goal = startGoal('Look at the notes', 'g', [user('Look at the notes')]);
  const observations = [{ id: 'a', type: 'tool', name: 'file_read', ok: true, executed: true, text: 'The notes.' }];
  const candidate = risk => goalCandidate(goal, { reply: 'Here they are.', observations, tools: ['file_read'], ...(risk ? { risk } : {}) });
  const prompt = state => goalReviewRequest(state, observations).systemPrompt;
  const verdict = risk => JSON.stringify({ decision: 'complete', reasonType: 'fulfilled', reason: 'Read.', risk, requirements: [{ text: 'notes', kind: 'external_fact', status: 'met', evidenceIds: ['a'] }] });
  assert.ok(prompt(candidate('normal')).endsWith(RISK_REVIEW_RULES));
  assert.equal(prompt(candidate()), prompt(candidate('high')), 'no question without a host that asks, or once the risk is high');
  assert.equal(prompt(candidate('normal')), prompt(candidate()) + RISK_REVIEW_RULES);

  const raised = reviewGoal(candidate('normal'), verdict('high'), observations);
  assert.deepEqual([raised.decision, raised.riskRaised], ['complete', true], 'the verdict itself is not changed');
  assert.equal('riskRaised' in reviewGoal(candidate('normal'), verdict('normal'), observations), false);
  assert.equal('riskRaised' in reviewGoal(candidate(), verdict('high'), observations), false);
  assert.equal('asksRisk' in goalSnapshot(raised) || 'riskRaised' in goalSnapshot(raised), false);

  const back = reviewGoal(candidate('normal'), JSON.stringify({ decision: 'continue', reasonType: 'lookup_missing', reason: 'More.', nextStep: 'Read the rest', risk: 'high', requirements: [{ text: 'rest', kind: 'external_fact', status: 'missing', evidenceIds: [] }] }), observations);
  assert.deepEqual([back.phase, back.riskRaised], ['working', true], 'work that goes on knows it too');
  assert.equal(prompt(goalCandidate(back, { reply: 'All of it.', observations, tools: ['file_read'], risk: 'normal' })).includes(RISK_REVIEW_RULES), false);
});
