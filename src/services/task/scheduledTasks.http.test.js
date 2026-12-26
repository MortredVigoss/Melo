import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { journey } from '../../testSupport/e2e/journey.js';
import { LOCAL_API_TOKEN_HEADER } from '../../web/localApiAuth.js';

const directory = await mkdtemp(join(tmpdir(), 'melo-journey-clock-')), clock = join(directory, 'ahead');
await writeFile(clock, '0');
test.after(() => rm(directory, { recursive: true, force: true }));

const INSTRUCTIONS = 'Write the digest into digest.md and say when it is there.';
const CREATE = { action: 'create', title: 'Digest', instructions: INSTRUCTIONS, repeat: 'interval', everyMinutes: 60, commands: ['make digest'],
  at: null, weekdays: null, id: null };
const pause = ms => new Promise(done => setTimeout(done, ms));
async function until(check, what) {
  for (const end = Date.now() + 30_000; Date.now() < end; await pause(50)) { const found = await check(); if (found) return found; }
  throw new Error(`Never happened: ${what}`);
}

// Sends one message, answers the schedule card and returns what it showed.
async function send(melo, chatId, content, granted) {
  const response = await fetch(`${melo.base}/api/chat/send/stream`, {
    method: 'POST', headers: { 'content-type': 'application/json', [LOCAL_API_TOKEN_HEADER]: melo.token }, body: JSON.stringify({ chatId, mode: 'chat', content }),
  });
  assert.equal(response.status, 200);
  const cards = [];
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const blocks = (buffer += chunk).split('\n\n');
    buffer = blocks.pop();
    for (const block of blocks) {
      const data = JSON.parse(block.match(/^data: (.*)$/m)?.[1] || '{}');
      if (!data.schedule) continue;
      cards.push(data.schedule);
      // Even an answer meant to last must not skip the next card.
      if (typeof granted === 'function') await granted(data.schedule);
      await melo.post('/api/tools/permission-response', { requestId: data.requestId, granted: Boolean(granted), scope: 'always', kind: data.kind });
    }
  }
  return cards;
}

let scheduled = 0, release;
test('a scheduled task is agreed to, runs at its time, leaves a record and is not run twice by a restart', { timeout: 120_000 }, journey({
  entry: 'src/server.js',
  env: { JOURNEY_CLOCK_FILE: clock, NODE_OPTIONS: `--import=${new URL('../../testSupport/e2e/movedClock.js', import.meta.url).href}` },
  model: { reply: request => {
    if (request.userText !== INSTRUCTIONS) return request.toolResults.length ? 'Settled.' : { toolCalls: [{ name: 'scheduled_task', arguments: CREATE }] };
    if (request.toolResults.length) return 'The digest is in digest.md.';
    assert.equal(request.tools.includes('scheduled_task'), false, 'a run cannot plan further runs');
    return ++scheduled === 1 ? { toolCalls: [{ name: 'file_write', arguments: { path: 'digest.md', content: 'Digest' } }] }
      : { stream: ['Working', new Promise(done => { release = done; })] };
  } },
}, async ({ melo, model }) => {
  const list = async () => (await melo.get('/api/scheduled-tasks')).tasks;
  const chatId = await melo.openChat();
  const [refused] = await send(melo, chatId, 'Prepare a digest every hour', false);
  assert.deepEqual([refused.title, refused.prompt, refused.when.minutes, refused.commands], ['Digest', INSTRUCTIONS, 60, ['make digest']]);
  assert.deepEqual(await list(), [], 'nothing is saved without the user');
  assert.equal((await send(melo, chatId, 'Prepare a digest every hour', true)).length, 1);
  assert.equal((await send(melo, chatId, 'Prepare a digest every hour', false)).length, 1, 'every new task asks');
  const [task] = await list();
  assert.deepEqual([task.status, task.runs.length, task.commands], ['ready', 0, ['make digest']]);
  assert.equal((await melo.get('/api/scheduled-tasks/pending')).pending, 1, 'the Mac app stays for it');

  // The same installation, a moment before the task is due.
  const startShortlyBefore = async time => { await writeFile(clock, String(time - 5000 - Date.now())); await melo.restart(); };
  await startShortlyBefore(task.nextRunAt);
  const ran = await until(async () => (await list()).find(row => row.runs.length === 1), 'the first run');
  assert.equal(ran.runs[0].outcome, 'completed', JSON.stringify(ran.runs[0]));
  assert.equal(ran.runs[0].dueAt, task.nextRunAt);
  assert.ok(Date.parse(ran.runs[0].startedAt) >= task.nextRunAt);
  assert.equal(ran.nextRunAt, task.nextRunAt + 60 * 60_000);
  assert.equal(await readFile(join(melo.home, 'workspaces/chats', ran.chatId, 'digest.md'), 'utf8'), 'Digest');
  await melo.openChat(ran.chatId);
  assert.match((await melo.bootstrap()).activeChat.messages.at(-1).content, /digest\.md/);
  assert.deepEqual((await melo.get('/api/runs?notice=0')).notices.map(row => [row.kind, row.chatId]), [['done', ran.chatId]], 'the end is told once');

  // The next run is cut off by the end of the process.
  await startShortlyBefore(ran.nextRunAt);
  await until(() => scheduled === 2 && release, 'the second run');
  assert.deepEqual((await melo.get('/api/runs')).runs.map(run => [run.kind, run.title, run.chatId]), [['task', 'Digest', ran.chatId]], 'the window lists it, and the app asks before it quits');
  process.kill(melo.pid(), 'SIGKILL');
  await until(() => melo.problems.splice(0).length, 'the end of the process');
  const before = model.turns().length;
  await melo.restart();
  release();
  const [cut] = await list();
  assert.deepEqual([cut.status, cut.runningSince, cut.runs.map(run => run.outcome)], ['waiting', null, ['interrupted', 'completed']]);
  await pause(1500);
  assert.equal(model.turns().length, before, 'the run that was cut off is not repeated');

  await assert.rejects(melo.post('/api/scheduled-tasks/action', { id: task.id, action: 'delete', version: task.version }), /TASK_CHANGED/);
  await melo.post('/api/scheduled-tasks/action', { id: task.id, action: 'delete', version: cut.version });
  await melo.restart();
  assert.deepEqual(await list(), []);
}));

// Opens a turn of the user that stops at a card, closes the window and returns the card.
async function leaveCard(melo, chatId, content) {
  const window = new AbortController();
  const response = await fetch(`${melo.base}/api/chat/send/stream`, { signal: window.signal,
    method: 'POST', headers: { 'content-type': 'application/json', [LOCAL_API_TOKEN_HEADER]: melo.token }, body: JSON.stringify({ chatId, mode: 'chat', content }),
  });
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const card = (buffer += chunk).match(/^event: tool_permission\ndata: (.*)\n/m);
    if (card) { window.abort(); return JSON.parse(card[1]); }
  }
  throw new Error('The turn ended without a card.');
}

const ROUTINE = 'Say what the time is.', ASIDE = 'Write the note.';
test('an open card holds only the run of its own task, which is made up once after the answer', { timeout: 120_000 }, journey({
  entry: 'src/server.js',
  env: { JOURNEY_CLOCK_FILE: clock, NODE_OPTIONS: `--import=${new URL('../../testSupport/e2e/movedClock.js', import.meta.url).href}` },
  model: { reply: request => {
    if (request.userText === ROUTINE) return 'It is noon.';
    if (request.toolResults.length) return 'Settled.';
    return request.userText === ASIDE ? { toolCalls: [{ name: 'bash', arguments: { command: 'echo note > note.txt', timeout: null, cwd: null, outside_sandbox: null } }] }
      : { toolCalls: [{ name: 'scheduled_task', arguments: { ...CREATE, title: request.userText, instructions: ROUTINE, commands: [] } }] };
  } },
}, async ({ melo }) => {
  await writeFile(clock, '0');
  await melo.restart();
  const list = async () => (await melo.get('/api/scheduled-tasks')).tasks.sort((a, b) => a.title.localeCompare(b.title));
  const chatId = await melo.openChat();
  for (const title of ['A', 'B', 'C']) await send(melo, chatId, title, true);
  // The first run makes the conversation of each task.
  for (const { id } of await list()) {
    await melo.post('/api/scheduled-tasks/action', { id, action: 'run' });
    await until(async () => (await list()).find(task => task.id === id).runs.length === 1, 'the first run');
  }
  const planned = await list(), counts = async () => (await list()).map(task => task.runs.length);
  await writeFile(clock, String(Math.min(...planned.map(task => task.nextRunAt)) - 10_000 - Date.now()));
  await melo.restart();
  const cards = [await leaveCard(melo, planned[0].chatId, ASIDE), await leaveCard(melo, planned[1].chatId, ASIDE)];

  await until(async () => (await counts())[2] === 2, 'the task that nothing holds');
  const held = await until(async () => { const tasks = await list(); return tasks[0].waitsForChat && tasks[1].waitsForChat && tasks; }, 'both others wait');
  assert.deepEqual(held.map(task => [task.runs.length, task.runningSince, task.waitsForChat]), [[1, null, true], [1, null, true], [2, null, false]]);
  await assert.rejects(melo.post('/api/scheduled-tasks/action', { id: held[0].id, action: 'run' }), /CHAT_BUSY/);
  assert.deepEqual((await melo.get('/api/runs')).runs.map(run => [run.kind, run.status]), [['chat', 'waiting'], ['chat', 'waiting']], 'the cards stay open');

  for (const { requestId, kind } of cards) await melo.post('/api/tools/permission-response', { requestId, granted: true, scope: 'once', kind });
  await until(async () => (await counts()).join() === '2,2,2', 'the runs that waited');
  await pause(1500);
  for (const [index, task] of (await list()).entries()) {
    assert.deepEqual([task.runs.length, task.runs[0].outcome, task.runs[0].dueAt, task.waitsForChat], [2, 'completed', planned[index].nextRunAt, false]);
  }
  for (const { chatId: own } of planned.slice(0, 2)) assert.equal(await readFile(join(melo.home, 'workspaces/chats', own, 'note.txt'), 'utf8'), 'note\n', 'the answer reached the card');
}));

test('a task has a creator and a work conversation; only its owner can confirm a matching change', { timeout: 120_000 }, journey({
  entry: 'src/server.js',
  model: { reply: ({ userText, toolResults }) => {
    if (toolResults.length || userText === INSTRUCTIONS) return 'Settled.';
    const [action, id] = userText.split(' ');
    const args = action === 'create' ? CREATE : { ...CREATE, action, id: id ?? null };
    return { toolCalls: [{ name: 'scheduled_task', arguments: args }] };
  } },
}, async ({ melo, model }) => {
  const list = async () => (await melo.get('/api/scheduled-tasks')).tasks;
  const chatList = async chatId => {
    await send(melo, chatId, 'list', false);
    const result = JSON.parse(model.turns().at(-1).toolResults.at(-1).output);
    assert.equal(result.ok, true);
    return result.output;
  };
  const owner = await melo.openChat();
  await send(melo, owner, 'create', true);
  const [task] = await list(), action = { id: task.id, action: 'run' };
  assert.notEqual(task.chatId, owner);
  assert.ok((await chatList(owner)).includes(task.id));
  const other = await melo.openChat();
  assert.ok(!(await chatList(other)).includes(task.id));
  assert.deepEqual(await send(melo, other, 'delete ' + task.id, true), []);
  assert.deepEqual(await send(melo, other, 'pause ' + task.id, true), []);
  assert.equal((await list())[0]?.status, 'ready');
  await melo.post('/api/scheduled-tasks/action', action);
  await until(async () => (await list())[0].runs.length, 'its first run');
  await melo.openChat(task.chatId);
  const [denied] = await send(melo, task.chatId, 'delete ' + task.id, false);
  assert.equal(denied.action, 'delete');
  assert.equal(denied.agentId, 'main');
  assert.equal(denied.status, 'ready');
  assert.equal((await list()).length, 1);
  await melo.openChat(owner);
  await send(melo, owner, 'delete ' + task.id, () => melo.openChat(other));
  assert.equal((await list()).length, 1, 'a different chat was selected during consent');
  await melo.openChat(owner);
  await send(melo, owner, 'delete ' + task.id, () => melo.post('/api/scheduled-tasks/action', { ...action, action: 'pause' }));
  assert.equal((await list())[0]?.status, 'paused', 'a stale confirmation cannot remove a changed task');
  const [agreed] = await send(melo, owner, 'delete ' + task.id, true);
  assert.equal(agreed.status, 'paused');
  assert.deepEqual(await list(), []);
}));

let failFirstAnswer = true;
test('a failed answer leaves the task waiting until the same answer succeeds', {timeout:120_000}, journey({
  entry: 'src/server.js',
  model: {reply: ({userText,toolResults}) => {
    if (userText === INSTRUCTIONS) return {toolCalls:[{name:'ask_user',arguments:{
      question:'How long?', plans:null, options:[{label:'Short',detail:null,recommended:null},{label:'Long',detail:null,recommended:null}]}}]};
    if (userText === 'Short') {
      if (failFirstAnswer) { failFirstAnswer = false; return {status:400,error:{code:'invalid_request_error'}}; }
      return 'A short digest.';
    }
    return toolResults.length ? 'Scheduled.' : {toolCalls:[{name:'scheduled_task',arguments:CREATE}]};
  }},
}, async ({melo}) => {
  const stored = async () => (await melo.get('/api/scheduled-tasks')).tasks[0];
  await send(melo,await melo.openChat(),'Create a digest',true);
  const task = await stored();
  await melo.post('/api/scheduled-tasks/action',{id:task.id,action:'run'});
  await until(async () => (await stored()).status === 'waiting','question');
  await melo.openChat(task.chatId);
  await send(melo,task.chatId,'Short',true);
  assert.ok((await melo.bootstrap()).activeChat.messages.at(-1).metadata.executionError);
  assert.equal((await stored()).status,'waiting');
  await send(melo,task.chatId,'Short',true);
  assert.equal((await melo.bootstrap()).activeChat.messages.at(-1).content,'A short digest.');
  assert.equal((await stored()).status,'ready');
}));
