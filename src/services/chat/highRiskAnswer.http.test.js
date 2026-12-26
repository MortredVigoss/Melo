import test from 'node:test';
import assert from 'node:assert/strict';
import { journey } from '../../testSupport/e2e/journey.js';
import { openWindow } from '../../testSupport/e2e/runWindow.js';

// Through the real server: the answering model says that a mistake in its answer could do serious harm.
// Only then does a second Agent read the answer, and no other turn costs a request more.
const SERIOUS = '孩子发烧39度，刚吃了退烧药', ORDINARY = '药店几点开门';
const said = chat => chat.messages.filter(row => row.role === 'assistant').map(row => row.content);

test('only an answer that says so is read by a second Agent, and the reader never sees the marker', { timeout: 60_000 }, journey({
  entry: 'src/server.js', model: { reply: ({ userText }) => userText === SERIOUS ? '先观察精神状态，持续高烧要就医。\n[HIGH RISK: 儿童用药]' : '一般早上九点。' },
}, async ({ melo, model }) => {
  const chatId = await melo.openChat();
  const ask = async (content, requestId) => {
    await openWindow(melo, '/api/chat/send/stream', { chatId, requestId, mode: 'chat', content }).ended;
    return model.requests.splice(0).map(row => row.kind).filter(kind => kind !== 'memory');
  };
  assert.deepEqual(await ask(ORDINARY, 'ordinary'), ['turn']);
  assert.deepEqual(await ask(SERIOUS, 'serious'), ['turn', 'review']);
  assert.deepEqual(await ask('谢谢', 'after'), ['turn'], 'an earlier serious matter does not make every later answer one');
  assert.deepEqual(said((await melo.bootstrap()).activeChat), ['一般早上九点。', '先观察精神状态，持续高烧要就医。', '一般早上九点。']);
}));
