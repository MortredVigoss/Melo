import test from 'node:test';
import assert from 'node:assert/strict';
import { HIGH_RISK_RULES, RISK_BEFORE_RULES } from '../../../shared/agent/riskLevel.js';
import { journey } from '../../testSupport/e2e/journey.js';
import { COMPLETE_CHECK } from '../../testSupport/e2e/modelFixture.js';
import { openWindow } from '../../testSupport/e2e/runWindow.js';

// A task that looks ordinary and turns out to be serious, through the real server.
const entry = 'src/server.js';
const START = '这两天总是没精神，帮我看看怎么回事', FOLLOW = '那我明天还能去跑步吗', OTHER = '帮我推荐几本适合周末读的科幻小说', BACK = '回到刚才说的没精神，这两天还要注意什么', NEW_WORDS = '晚上睡觉的时候小腿会肿起来';
const REASON = '描述的情况可能危及健康。';
const search = { name: 'search_history', arguments: { query: 'x', limit: null, after: null, chatId: null, scope: null } };
const raise = { name: 'raise_risk', arguments: { reason: REASON } };
const bash = { name: 'bash', arguments: { command: 'echo seen >> log.txt', timeout: null, cwd: null, outside_sandbox: null } };
const start = (melo, chatId, content, requestId = `r-${content}`.replace(/[^\w-]/g, '') + Math.random().toString(36).slice(2)) =>
  ({ requestId, window: openWindow(melo, '/api/chat/send/stream', { chatId, requestId, mode: 'chat', content }) });
const say = async (...args) => { const run = start(...args); await run.window.ended; return run.window; };
const notes = async (melo, chatId) => (await melo.get(`/api/chat/scenes?${new URLSearchParams({ chatId })}`)).scenes.map(scene => scene.pipeline.find(row => row.messageId === 'stage.risk')).map(row => row && (row.outputMessageId || row.output));
const sent = request => JSON.stringify(request.body.input);

test('a task that turns serious in the middle is high risk from then on, in the whole topic and nowhere else', { timeout: 100_000 }, journey({
  entry, model: { reply: ({ userText, toolResults }) => userText === START && !toolResults.length ? { toolCalls: [raise, bash] } : '好的，已回答。' },
}, async ({ melo, model }) => {
  const chatId = await melo.openChat();
  const { window } = start(melo, chatId, START);
  // A higher risk opens no door: the command beside it still waits for the user.
  const card = await window.see('tool_permission');
  await melo.post('/api/tools/permission-response', { requestId: card.requestId, granted: false, kind: 'file_safety' });
  await window.ended;
  const [first, second] = model.turns();
  assert.ok(first.tools.includes('raise_risk') && !sent(first).includes(HIGH_RISK_RULES));
  assert.deepEqual(second.toolResults.map(row => JSON.parse(row.output).ok), [true, false]);
  assert.ok(second.toolResults[0].output.includes('high risk now'), 'the rules of a high-risk task reach the model at once');
  assert.deepEqual(second.tools, first.tools, 'the tool list of the turn does not change');

  // The follow-up shows nothing by its words. It is high after a restart as well.
  await melo.restart();
  await melo.openChat(chatId);
  await say(melo, chatId, FOLLOW);
  assert.equal(model.turns().at(-1).tools.includes('raise_risk'), false, 'nothing is left to raise');
  await say(melo, chatId, OTHER);
  assert.ok(model.turns().at(-1).tools.includes('raise_risk') && sent(model.turns().at(-1)).includes(RISK_BEFORE_RULES), 'another topic is judged from the start');
  await say(melo, chatId, BACK);
  assert.deepEqual((await notes(melo, chatId)).toReversed(), [REASON, 'output.riskTopic', undefined, 'output.riskTopic']);
  const saved = (await melo.bootstrap()).activeChat.messages.filter(row => row.role === 'user').map(row => row.metadata.risk);
  assert.deepEqual(saved, ['high', 'high', undefined, 'high']);
}));

test('a serious matter that goes on in new words is raised by the model, which was told what came before', { timeout: 60_000 }, journey({
  entry, model: { reply: ({ userText, toolResults }) => userText === START && !toolResults.length || userText === NEW_WORDS && !toolResults.length ? { toolCalls: [raise] } : '好的，已回答。' },
}, async ({ melo, model }) => {
  const chatId = await melo.openChat();
  for (const text of [START, NEW_WORDS, OTHER, '再推荐两本']) await say(melo, chatId, text);
  // One request more only where the risk was raised, and an answer without tools needs no evidence.
  assert.deepEqual(model.turns().map(row => row.userText), [START, START, NEW_WORDS, NEW_WORDS, OTHER, '再推荐两本']);
  assert.deepEqual(model.turns().map(row => sent(row).includes(RISK_BEFORE_RULES)), [false, false, true, true, true, false]);
  assert.deepEqual((await notes(melo, chatId)).toReversed(), [REASON, REASON, undefined, undefined]);
  const replies = (await melo.bootstrap()).activeChat.messages.filter(row => row.role === 'assistant').map(row => row.content);
  assert.deepEqual(replies, Array(4).fill('好的，已回答。'));
}));

test('what the user adds in the middle can raise the risk', { timeout: 60_000 }, async t => {
  let release; const held = new Promise(done => { release = done; });
  await journey({
    entry, model: { reply: async (request, turns) => { if (turns > 1) return '好的，已回答。'; await held; return { toolCalls: [search] }; } },
  }, async ({ melo, model }) => {
    const chatId = await melo.openChat();
    const { window, requestId } = start(melo, chatId, START);
    while (!model.turns().length) await new Promise(done => setTimeout(done, 20));
    await melo.post('/api/chat/supplement', { chatId, requestId, supplementId: 'more', content: '对了，这几天刚换了一种药' });
    release();
    await window.ended;
    assert.ok(sent(model.turns()[1]).includes(HIGH_RISK_RULES));
    assert.deepEqual(await notes(melo, chatId), ['output.riskSupplement']);
  })(t);
});

test('the check before delivery can raise it too, and an ordinary task costs no further request', { timeout: 60_000 }, async t => {
  let risk = 'normal';
  await journey({
    entry, model: { reply: ({ toolResults }) => toolResults.length ? '好的，已回答。' : { toolCalls: [search] }, internal: { check: () => JSON.stringify({ ...COMPLETE_CHECK, risk }) } },
  }, async ({ melo, model }) => {
    const kinds = () => model.requests.splice(0).map(row => row.kind).filter(kind => kind !== 'memory');
    const ordinary = await melo.openChat();
    await say(melo, ordinary, START);
    const cost = kinds();
    assert.deepEqual(cost.filter(kind => kind === 'check').length, 1);
    assert.deepEqual(await notes(melo, ordinary), [undefined]);
    risk = 'high';
    const chatId = await melo.openChat();
    await say(melo, chatId, START);
    const raised = kinds();
    assert.deepEqual(raised.filter(kind => kind !== 'check'), cost.filter(kind => kind !== 'check'));
    assert.equal(raised.filter(kind => kind === 'check').length, 2, 'the check that raised the risk is followed by one independent review');
    assert.deepEqual(await notes(melo, chatId), ['output.riskCheck']);
    risk = 'normal';
    await say(melo, chatId, FOLLOW);
    assert.deepEqual(await notes(melo, chatId), ['output.riskTopic', 'output.riskCheck'], 'a later check does not lower it');
  })(t);
});
