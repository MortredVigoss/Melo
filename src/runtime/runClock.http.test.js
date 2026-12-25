// The time limits of a turn on the real server, with clocks that move while it runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { journey } from '../testSupport/e2e/journey.js';
import { LOCAL_API_TOKEN_HEADER } from '../web/localApiAuth.js';

const HALF_HOUR = 30 * 60_000;
const directory = await mkdtemp(join(tmpdir(), 'melo-clocks-'));
test.after(() => rm(directory, { recursive: true, force: true }));

function check({ userText }) {
  const { goal, observations } = JSON.parse(userText);
  const evidenceIds = observations.filter(row => row.name === 'file_write' && row.ok && row.executed).map(row => row.id);
  return JSON.stringify({ evaluationValid: true, needsEvaluation: false, turnKind: 'task', nextStep: '', decision: evidenceIds.length ? 'complete' : 'continue', reasonType: 'fulfilled', reason: 'Checked.',
    requirements: [{ text: goal, kind: 'external_effect', status: evidenceIds.length ? 'met' : 'missing', evidenceIds }] });
}

async function turn(melo, on) {
  const chatId = await melo.openChat(), events = [];
  const response = await fetch(`${melo.base}/api/chat/send/stream`, { method: 'POST', headers: { 'content-type': 'application/json', [LOCAL_API_TOKEN_HEADER]: melo.token },
    body: JSON.stringify({ chatId, requestId: 'run', mode: 'chat', content: 'Do the work' }) });
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
      const event = /^event: (.*)$/m.exec(buffer.slice(0, end))?.[1], data = /^data: (.*)$/m.exec(buffer.slice(0, end))?.[1];
      if (!event) continue;
      events.push(event);
      const payload = JSON.parse(data);
      if (event === 'tool_permission') await on(() => melo.post('/api/tools/permission-response', { requestId: payload.requestId, granted: true, scope: 'once', kind: 'file_safety' }));
      if (event === 'done') return { chatId, reply: payload.assistantMessage };
      if (event === 'error') assert.fail(JSON.stringify(payload));
    }
  }
  assert.fail(`no reply after ${events.join(', ')}`);
}

const moved = (name, reply) => {
  const file = join(directory, name);
  return { file, options: { entry: 'src/server.js', model: { reply, internal: { check } },
    env: { JOURNEY_CLOCKS_FILE: file, NODE_OPTIONS: `--import=${new URL('../testSupport/e2e/movableClocks.js', import.meta.url).href}` } } };
};
const pause = ms => new Promise(done => setTimeout(done, ms));

const WRITE = { name: 'file_write', arguments: { path: 'result.txt', content: 'result' } };
const written = (melo, chatId) => readFile(join(melo.home, 'workspaces/chats', chatId, 'result.txt'), 'utf8');

const corrected = moved('corrected', request => request.toolResults.length ? 'The work is done.' : { toolCalls: [WRITE] });
test('a turn whose question outlasts a correction of the date ends with its reply', { timeout: 60_000 }, journey(corrected.options, async ({ melo }) => {
  const { chatId, reply } = await turn(melo, async allow => {
    await writeFile(corrected.file, '5000 0');
    await pause(300);
    await allow();
  });
  assert.match(reply.content, /The work is done/);
  assert.equal(await written(melo, chatId), 'result');
}));

const asleep = moved('asleep', request => [{ toolCalls: [{ name: 'bash', arguments: { command: 'sleep 2; echo ready', timeout: null, cwd: null, outside_sandbox: null } }] }, { toolCalls: [WRITE] }][request.toolResults.length] || 'The work is done.');
test('a turn that sleeps through its time limit with the machine goes on afterwards', { timeout: 60_000 }, journey(asleep.options, async ({ melo }) => {
  let sleep;
  const { chatId, reply } = await turn(melo, async allow => {
    await allow();
    // The command is under way when the machine goes to sleep, and ends after it woke.
    sleep ??= pause(700).then(() => writeFile(asleep.file, `${HALF_HOUR} ${HALF_HOUR}`));
  });
  await sleep;
  assert.match(reply.content, /The work is done/);
  assert.equal(await written(melo, chatId), 'result');
}));
