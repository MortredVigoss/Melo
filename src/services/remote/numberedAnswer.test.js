import test from 'node:test';
import assert from 'node:assert/strict';
import { answerByNumber, renderTelegramTransportText } from './telegramPolling.js';

const question = { role: 'assistant', content: '车票都查好了。\n\n哪天出发？', choices: { kind: 'question', question: '哪天出发？', options: [{ label: '周六' }, { label: '周日', detail: '人少', recommended: true }] } };
const suggestions = { role: 'assistant', content: '订好了。', choices: { kind: 'next', options: [{ label: '加个行李清单' }] } };

test('a chat app gets the answers as a numbered list, and a number sent back means the answer on that line', () => {
  const text = renderTelegramTransportText(question);
  const lines = text.split('\n').filter(line => /^\d\. /.test(line));
  assert.equal(lines.length, 2);
  for (const [index, line] of lines.entries()) {
    const label = line.replace(/^\d\. /, '').split(' — ')[0];
    assert.equal(answerByNumber(String(index + 1), { messages: [question] }), label, 'the number is the one the user was shown');
  }
});

test('anything else the user writes is passed on as it is', () => {
  const chat = { messages: [question] };
  for (const text of ['3', '0', '2个人去', '周六下午吧', '']) assert.equal(answerByNumber(text, chat), text);
  assert.equal(answerByNumber('1', { messages: [suggestions] }), '1', 'suggestions are not numbered here');
  assert.equal(answerByNumber('1', { messages: [question, { role: 'user', content: '周六' }] }), '1', 'an answered question is closed');
  assert.equal(answerByNumber('1', undefined), '1');
  assert.equal(renderTelegramTransportText(suggestions), '订好了。');
});
