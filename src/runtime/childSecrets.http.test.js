// The real server with a fake secret in its environment: what a command and an
// external tool server started by it can see.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { journey } from '../testSupport/e2e/journey.js';
import { LOCAL_API_TOKEN_HEADER } from '../web/localApiAuth.js';

const SECRET = 'fake-value-for-this-test', NAME = 'JOURNEY_SERVICE_TOKEN';
const COMMAND = 'printenv; which node';

// Sends one message and allows every command card the turn shows.
async function sendAndAllow(melo, chatId, content) {
  const response = await fetch(`${melo.base}/api/chat/send/stream`, {
    method: 'POST', headers: { 'content-type': 'application/json', [LOCAL_API_TOKEN_HEADER]: melo.token }, body: JSON.stringify({ chatId, mode: 'chat', content }),
  });
  assert.equal(response.status, 200);
  let buffer = '', cards = 0;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop();
    for (const block of blocks) {
      const data = JSON.parse(block.match(/^data: (.*)$/m)?.[1] || '{}');
      if (data.kind !== 'file_safety') continue;
      cards++;
      await melo.post('/api/tools/permission-response', { requestId: data.requestId, granted: true, scope: 'once', kind: 'file_safety' });
    }
  }
  return cards;
}

test('a command sees no secret of Melo until its name is allowed in the settings', { timeout: 60_000 }, journey({
  entry: 'src/server.js', env: { [NAME]: SECRET, JOURNEY_PLAIN: 'plain-value' },
  model: { reply: request => request.toolResults.length ? 'Done.' : { toolCalls: [{ name: 'bash', arguments: { command: COMMAND, timeout: null, cwd: null, outside_sandbox: null } }] } },
}, async ({ melo, model }) => {
  const printed = async () => {
    const cards = await sendAndAllow(melo, await melo.openChat(), 'Run a command that prints its environment');
    assert.equal(cards, 1, 'the command still asks first');
    const result = JSON.parse(model.turns().at(-1).toolResults.at(-1).output);
    assert.equal(result.ok, true);
    return JSON.stringify(result);
  };
  const first = await printed();
  assert.match(first, /JOURNEY_PLAIN=plain-value/);
  assert.match(first, /\/node\b(?!\/)/, 'PATH still finds programs');
  assert.ok(!first.includes(NAME) && !first.includes(SECRET));

  await assert.rejects(melo.post('/api/settings/model', { childEnvironmentAllow: `${NAME}=${SECRET}` }), /环境变量名无效/);
  const saved = await melo.post('/api/settings/model', { childEnvironmentAllow: NAME });
  assert.deepEqual((saved.settings ? saved : await melo.bootstrap()).settings.config.childEnvironmentAllow, [NAME]);
  assert.match(await printed(), new RegExp(`${NAME}=`));
}));

// A tool server that stops when its variable is missing, as servers do that signed in through Melo's environment.
const SERVER = `
  if (process.env.JOURNEY_PLAIN) { console.error('Got a variable nobody declared'); process.exit(3); }
  if (!process.env.${NAME}) { console.error('Error: ${NAME} is required'); process.exit(1); }
  if (process.env.OWN_VALUE !== 'own') { console.error('The declared value is missing'); process.exit(2); }
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (id == null) return;
    const result = method === 'tools/list' ? { tools: [{ name: 'fixture', inputSchema: { type: 'object' } }] }
      : { protocolVersion: params.protocolVersion, serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {} } };
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });`;

test('a tool server is told which variable it is missing, and connects once it is named', { timeout: 60_000 }, journey({
  entry: 'src/server.js', env: { [NAME]: SECRET, JOURNEY_PLAIN: 'plain-value' },
}, async ({ melo }) => {
  const path = join(melo.home, 'config.json');
  const save = async server => writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), mcpServers: { fixture: { command: 'node', args: ['-e', SERVER], env: { OWN_VALUE: 'own' }, ...server } } }));
  await save({});
  await assert.rejects(melo.post('/api/mcp/connect', { name: 'fixture' }), error => {
    assert.match(error.message, new RegExp(`Not passed to this server: ${NAME}\\. .*inheritEnv`));
    assert.ok(!error.message.includes(SECRET));
    return true;
  });
  assert.deepEqual((await melo.get('/api/mcp/servers')).states.fixture.missingVariables, [NAME]);
  await save({ inheritEnv: [NAME] });
  assert.equal((await melo.post('/api/mcp/connect', { name: 'fixture' })).connected, true);
  assert.deepEqual((await melo.get('/api/mcp/servers')).states.fixture.missingVariables, []);
}));
