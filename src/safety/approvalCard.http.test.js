import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { journey } from '../testSupport/e2e/journey.js';
import { LOCAL_API_TOKEN_HEADER } from '../web/localApiAuth.js';

const bash = command => ({ name: 'bash', arguments: { command, timeout: null, cwd: null, outside_sandbox: null } });

// Sends one message, answers every question with `answer(card)` and returns the cards.
async function send(melo, chatId, content, answer) {
  const cards = [];
  const response = await fetch(melo.base + '/api/chat/send/stream', { method: 'POST', headers: { 'content-type': 'application/json', [LOCAL_API_TOKEN_HEADER]: melo.token },
    body: JSON.stringify({ chatId, requestId: `request-${content.length}`, mode: 'chat', content }) });
  assert.equal(response.status, 200);
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
      const block = buffer.slice(0, end);
      if (/^event: (.*)$/m.exec(block)?.[1] !== 'tool_permission') continue;
      const card = JSON.parse(/^data: (.*)$/m.exec(block)[1]);
      cards.push(card);
      await melo.post('/api/tools/permission-response', { requestId: card.requestId, granted: answer(card), scope: 'once', ...(card.kind === 'file_safety' ? { kind: 'file_safety' } : {}) });
    }
  }
  return cards;
}

const LONG = `cat > report.txt <<'EOF'\n${'an ordinary line of the report\n'.repeat(400)}EOF\necho done > last-step.txt`;
test('the approval card holds the whole command that runs', { timeout: 60_000 }, journey({ entry: 'src/server.js',
  model: { reply: ({ toolResults }) => toolResults.length ? 'Done.' : { toolCalls: [bash(LONG)] } },
}, async ({ melo }) => {
  const chatId = await melo.openChat();
  const cards = await send(melo, chatId, 'Write the report with a command', () => true);
  assert.deepEqual(cards.map(card => card.command), [LONG]);
  assert.equal(await readFile(join(melo.home, 'workspaces/chats', chatId, 'last-step.txt'), 'utf8'), 'done\n');
}));

// The member tries the command and is refused; then the lead tries it itself.
const COMMAND = 'echo x > x.txt';
const HANDOVER = { name: 'route_task', arguments: { resume: null, role: 'execute', task: `Run the command ${COMMAND}`, scope: 'step', context: null, benefit: { kind: 'specialized_context', reason: 'separate execution' } } };
let member = 0;
test('a command refused to a member is not asked again by the lead', { timeout: 60_000 }, journey({ entry: 'src/server.js', model: {
  reply: ({ toolResults }) => toolResults.length > 1 ? 'It was refused.' : { toolCalls: [toolResults.length ? bash(COMMAND) : HANDOVER] },
  internal: { check: () => undefined, other: () => member++ ? 'The user refused it.' : { toolCalls: [bash(COMMAND)] } },
} }, async ({ melo, model }) => {
  const chatId = await melo.openChat();
  const cards = await send(melo, chatId, 'Run the command and write x', card => card.kind === 'task_scope');
  assert.ok(member, 'the member ran');
  assert.deepEqual(cards.filter(card => card.kind === 'file_safety').map(card => card.command), [COMMAND]);
  assert.equal(JSON.parse(model.turns().at(-1).toolResults.at(-1).output).code, 'PERMISSION_DENIED');
  assert.equal(await readFile(join(melo.home, 'workspaces/chats', chatId, 'x.txt'), 'utf8').catch(error => error.code), 'ENOENT');
}));
