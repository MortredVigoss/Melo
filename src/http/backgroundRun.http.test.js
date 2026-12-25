import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LOCAL_API_TOKEN_HEADER } from '../web/localApiAuth.js';
import { journey } from '../testSupport/e2e/journey.js';

// The real server without a window: what a client sees that goes away and comes back.
const entry = 'src/server.js';
const FILE = 'notes.txt', LONG = 'A long task', QUIT = 'A task cut off by a quit', WRITE = 'Write the file';
const until = async (what, check) => {
  for (const end = Date.now() + 15_000; Date.now() < end;) { const value = await check(); if (value) return value; await new Promise(done => setTimeout(done, 25)); }
  throw new Error(`Timed out: ${what}`);
};

// A window: it reads the events of a run until it closes.
function openWindow(melo, path, body) {
  const controller = new AbortController(), events = [];
  const headers = { 'content-type': 'application/json', [LOCAL_API_TOKEN_HEADER]: melo.token };
  const ended = (async () => {
    const response = await fetch(melo.base + path, { method: body ? 'POST' : 'GET', headers, ...(body ? { body: JSON.stringify(body) } : {}), signal: controller.signal });
    if (!response.ok) { events.push({ event: `http ${response.status}`, payload: await response.json() }); return; }
    let buffer = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
        const event = /^event: (.*)$/m.exec(buffer.slice(0, end)), data = /^data: (.*)$/m.exec(buffer.slice(0, end));
        if (event) events.push({ event: event[1], payload: JSON.parse(data[1]) });
      }
    }
  })().catch(error => { if (!controller.signal.aborted) throw error; });
  const find = name => events.findLast(row => row.event === name)?.payload;
  return { events, ended, find, see: (name, test = () => true) => until(name, () => { const payload = find(name); return payload && test(payload) && payload; }), close: async () => { controller.abort(); await ended; } };
}

// The completion check goes by what the tools really did. A plain answer gets the usual one.
function check({ userText }) {
  const { goal, observations } = JSON.parse(userText);
  const evidenceIds = observations.filter(row => row.ok && row.executed).map(row => row.id);
  if (!evidenceIds.length) return undefined;
  return JSON.stringify({ evaluationValid: true, needsEvaluation: false, turnKind: 'task', nextStep: '', decision: 'complete', reasonType: 'fulfilled', reason: 'Written.',
    requirements: [{ text: goal, kind: 'external_effect', status: 'met', evidenceIds }] });
}

test('a run goes on without its window, waits for the user, and ends only when stopped', { timeout: 90_000 }, async t => {
  const rest = Promise.withResolvers();
  await journey({
    entry, model: {
      reply: request => request.userText === LONG ? { stream: ['The first half', rest.promise, ' and the rest.'] }
        : request.userText === QUIT ? { stream: ['Never', new Promise(() => {})] }
          : request.toolResults.length ? 'The file is written.' : { toolCalls: [{ name: 'file_write', arguments: { path: FILE, content: 'saved later' } }] },
      internal: { check },
    },
    // Four seconds of work beside what the turn keeps for its answer.
    env: { MELO_RUN_DEADLINE_MS: '64000' },
  }, async ({ melo, model }) => {
    const send = async (content, requestId, chatId) => {
      chatId ??= await melo.openChat();
      const body = { chatId, requestId, mode: 'chat', content };
      return { chatId, requestId, body, window: openWindow(melo, '/api/chat/send/stream', body) };
    };
    const runs = async () => (await melo.get('/api/runs')).runs;
    const replies = async chatId => { await melo.openChat(chatId); return (await melo.bootstrap()).activeChat.messages.filter(row => row.role === 'assistant').map(row => row.content); };

    // The window closes in the middle of the answer.
    const long = await send(LONG, 'long-task');
    await long.window.see('delta', payload => /first half/.test(payload.text));
    const start = await melo.get('/api/runs');
    assert.deepEqual(start.runs.map(run => [run.chatId, run.requestId, run.status, run.title]), [[long.chatId, 'long-task', 'running', LONG]]);
    await long.window.close();
    assert.deepEqual((await runs()).map(run => run.requestId), ['long-task'], 'the run does not end with its window');

    // Another window finds it, sees what was missed and gets the end. The model was asked once.
    const again = openWindow(melo, `/api/runs/stream?${new URLSearchParams({ chatId: long.chatId, requestId: 'long-task' })}`);
    assert.equal((await again.see('delta')).text, 'The first half');
    const resent = openWindow(melo, '/api/chat/send/stream', long.body);
    await resent.see('delta');
    rest.resolve();
    for (const window of [again, resent]) assert.match((await window.see('done')).assistantMessage.content, /^The first half and the rest\./);
    assert.equal(model.turns().filter(request => request.userText === LONG).length, 1);
    assert.deepEqual((await melo.get(`/api/runs?notice=${start.notice}`)).notices.map(row => [row.kind, row.chatId]), [['done', long.chatId]], 'and the end is told once');
    const other = openWindow(melo, '/api/chat/send/stream', { ...long.body, requestId: 'long-task', content: 'Something else' });
    assert.equal((await other.see('error')).code, 'REQUEST_ID_CONFLICT');

    // A question with nobody there: it waits past the time limit of the turn, and nothing is written.
    const write = await send(WRITE, 'write-task');
    const question = await write.window.see('tool_permission');
    await write.window.close();
    const path = join(melo.home, 'workspaces', 'chats', write.chatId, FILE), onDisk = () => readFile(path, 'utf8').catch(error => error.code);
    await new Promise(done => setTimeout(done, 5000));
    assert.deepEqual((await runs()).map(run => run.status), ['waiting']);
    assert.equal(await onDisk(), 'ENOENT', 'a waiting run never answers itself');
    const back = openWindow(melo, `/api/runs/stream?${new URLSearchParams({ chatId: write.chatId, requestId: 'write-task' })}`);
    assert.equal((await back.see('tool_permission')).requestId, question.requestId, 'the same question is there for the window that comes back');
    await melo.post('/api/tools/permission-response', { requestId: question.requestId, granted: true, scope: 'once', kind: 'file_safety' });
    assert.match((await back.see('done')).assistantMessage.content, /The file is written/);
    assert.equal(await onDisk(), 'saved later');

    // The stop button ends the work itself.
    const stopped = await send(QUIT, 'stopped-task');
    await stopped.window.see('delta');
    assert.deepEqual(await melo.post('/api/runs/stop', { chatId: stopped.chatId, requestId: 'stopped-task' }), { stopped: true });
    await stopped.window.see('aborted');
    assert.deepEqual(await runs(), []);
    assert.deepEqual(await replies(stopped.chatId), []);
    assert.deepEqual(await melo.post('/api/runs/stop', { chatId: stopped.chatId, requestId: 'stopped-task' }), { stopped: false });

    // A quit ends the run, records it as cut off, and the next start does not repeat it.
    const quit = await send(QUIT, 'quit-task');
    await quit.window.see('delta');
    const asked = model.turns().length;
    await melo.restart();
    await quit.window.ended.catch(() => {});
    const saved = JSON.parse(await readFile(join(melo.home, 'desktop/state.json'), 'utf8')).chatRuns;
    assert.deepEqual(['stopped-task', 'quit-task'].map(id => saved.find(run => run.requestId === id)).map(run => [run.status, run.errorCode]),
      [['cancelled', 'ABORTED'], ['interrupted', 'MELO_CLOSING']]);
    assert.deepEqual(await runs(), []);
    assert.equal(model.turns().length, asked);
  })(t);
});
