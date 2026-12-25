import test from 'node:test';
import assert from 'node:assert/strict';
import { topicRisk } from './riskLevel.js';
import { classifyLocalRequest, classifyRisk } from './retrieval/intentRouter.js';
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
  assert.deepEqual(classifyLocalRequest(FOLLOW, { contextMessages: messages }), { taskType: 'factual', riskLevel: 'high', riskFromTopic: true });
  assert.deepEqual(classifyLocalRequest(FOLLOW), { taskType: 'factual', riskLevel: 'normal' });
  assert.deepEqual(classifyLocalRequest(OTHER, { contextMessages: [...messages, user(OTHER)] }), { taskType: 'factual', riskLevel: 'normal', riskBefore: true });
  assert.equal('riskFromTopic' in classifyLocalRequest(SERIOUS, { contextMessages: messages }), false);
  assert.equal(evaluate({ version: 1, op: 'intent', text: FOLLOW, messages: messages.map(({ role, content }) => ({ role, content })) }).value.riskLevel, 'high');
});
