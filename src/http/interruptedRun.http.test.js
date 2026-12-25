import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deliveryStatus } from '../shared/warRoom.js';
import { journey } from '../testSupport/e2e/journey.js';
import { openWindow, until } from '../testSupport/e2e/runWindow.js';

// What a conversation knows after Melo ended under a turn: by a kill in the middle of a command, and by a quit.
const entry = 'src/server.js';
const KILLED = 'Two commands, one after the other', ASKED = 'One command that nobody allows', NEXT = 'Go on';
const bash = command => ({ name: 'bash', arguments: { command, timeout: null, cwd: null, outside_sandbox: null } });
const send = async (melo, content, requestId) => {
  const chatId = await melo.openChat();
  const window = openWindow(melo, '/api/chat/send/stream', { chatId, requestId, mode: 'chat', content });
  // The connection breaks when the server is killed.
  window.ended.catch(() => {});
  return { chatId, window };
};
const run = async (melo, requestId) => JSON.parse(await readFile(join(melo.home, 'desktop/state.json'), 'utf8')).chatRuns.find(row => row.requestId === requestId);
const traces = async (melo, chatId) => { await melo.openChat(chatId); return (await melo.bootstrap()).activeChat.messages.filter(row => row.kind === 'tool-trace').map(row => row.content); };
const scene = async (melo, chatId) => (await melo.get(`/api/chat/scenes?${new URLSearchParams({ chatId })}`)).scenes[0];
const nextInput = async (melo, model, chatId) => {
  await openWindow(melo, '/api/chat/send/stream', { chatId, requestId: `after-${chatId}`, mode: 'chat', content: NEXT }).ended;
  return JSON.stringify(model.turns().at(-1).body.input);
};

test('after a kill in the middle of a command the next turn knows what ran and what may have run', { timeout: 80_000 }, journey({
  entry, model: { reply: ({ userText, toolResults }) => userText === NEXT ? 'Going on.'
    : { toolCalls: [bash(toolResults.length ? 'echo second >> log.txt; sleep 5' : 'echo first >> log.txt')] } },
}, async ({ melo, model }) => {
  const { chatId, window } = await send(melo, KILLED, 'killed');
  const log = () => readFile(join(melo.home, 'workspaces/chats', chatId, 'log.txt'), 'utf8').catch(() => '');
  const answered = new Set();
  for (const text of ['first\n', 'first\nsecond\n']) {
    const card = await window.see('tool_permission', ({ requestId }) => !answered.has(requestId));
    answered.add(card.requestId);
    await melo.post('/api/tools/permission-response', { requestId: card.requestId, granted: true, scope: 'once', kind: 'file_safety' });
    await until('the command has begun', async () => await log() === text);
  }
  const asked = model.turns().length;
  await melo.kill();
  await melo.restart();
  const [trace, ...more] = await traces(melo, chatId);
  assert.match(trace, /本轮已中断，之前已执行 1 次[^\n]*\n1\. bash\(command=echo first >> log\.txt\) ✓\n可能已执行 1 次[^\n]*\n1\. bash\(command=echo second >> log\.txt; sleep 5\)$/);
  assert.equal((await run(melo, 'killed')).status, 'interrupted');

  // Another start adds nothing, and nothing started by itself.
  await melo.restart();
  assert.deepEqual([more, await traces(melo, chatId)], [[], [trace]]);
  assert.equal(model.turns().length, asked);
  const input = await nextInput(melo, model, chatId);
  for (const part of ['echo first >> log.txt', '可能已执行', 'echo second >> log.txt']) assert.ok(input.includes(part), part);
  assert.equal(await log(), 'first\nsecond\n');
}));

test('a quit while a card is open is an interruption, runs nothing and is over at once', { timeout: 60_000 }, journey({
  entry, model: { reply: ({ userText }) => userText === NEXT ? 'Going on.' : { toolCalls: [bash('echo done >> log.txt')] } },
}, async ({ melo, model }) => {
  const { chatId, window } = await send(melo, ASKED, 'quit');
  await window.see('tool_permission');
  const from = performance.now();
  await melo.stop();
  const took = performance.now() - from;
  // A connection that is kept alive used to add about four seconds.
  assert.ok(took < 3000, `the quit took ${Math.round(took)} ms`);
  await melo.restart();
  assert.deepEqual([(await run(melo, 'quit')).status, deliveryStatus(await scene(melo, chatId))], ['interrupted', 'interrupted']);
  const [trace] = await traces(melo, chatId);
  assert.equal(trace, '[工具轨迹] 本轮已中断。\n没有执行 1 次：\n1. bash(command=echo done >> log.txt) ✗ ABORTED');
  assert.ok((await nextInput(melo, model, chatId)).includes('没有执行 1 次'));
}));
