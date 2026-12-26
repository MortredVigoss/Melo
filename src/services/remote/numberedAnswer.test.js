import test from 'node:test';
import assert from 'node:assert/strict';
import { renderTelegramTransportText } from './telegramPolling.js';
import { messageForModel } from '../../../shared/agent/choices.js';

const question = { role: 'assistant', content: '车票都查好了。\n\n哪天出发？', choices: { kind: 'question', question: '哪天出发？', options: [{ label: '周六' }, { label: '周日', detail: '人少', recommended: true }] } };
const suggestions = { role: 'assistant', content: '订好了。', choices: { kind: 'next', options: [{ label: '加个行李清单' }] } };

// Whatever the user writes back, "2" or "2 + 不要早起", reaches the model as it is.
test('a chat app shows the answers with the numbers the model reads', () => {
  const lines = renderTelegramTransportText(question).split('\n').filter(line => /^\d\. /.test(line)).map(line => line.split(' — ')[0]);
  assert.deepEqual(lines, ['1. 周六', '2. 周日']);
  assert.ok(messageForModel(question.content, question.choices).endsWith(`: ${lines.join(' | ')}]`));
  assert.equal(renderTelegramTransportText(suggestions), '订好了。');
});
