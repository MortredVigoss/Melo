import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { initialTurnPolicy } from '../../../../shared/agent/turnAccess.js';
import { journey } from '../../../testSupport/e2e/journey.js';
import { LOCAL_API_TOKEN_HEADER } from '../../../web/localApiAuth.js';

const READING = { taskType: 'factual', risk: 'normal', restrictions: [], requestedEffects: [], needsCurrentData: false, continuesPrevious: false, replyLanguage: 'en', refersToPreviousAttachment: false, linksToRead: [] };
const GUIDANCE = 'Retrieve public evidence when needed';
// The same wish in words the rules do not know. The reader below is the only one who understands them.
const OFFLINE = ['Keep this one between you and me, nothing from outside', 'Bitte rein aus dem Kopf beantworten', '这次就凭你自己的本事答'];
const NEWS = ['latest news today', 'what are the latest prices today'];

async function searchService(t) {
  const queries = [];
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    queries.push(JSON.parse(raw).query);
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results: [{ title: 'Result', url: 'https://example.com/a', snippet: 'Found text' }] }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { queries, endpoint: `http://127.0.0.1:${server.address().port}/search` };
}

// The model always wants to search first, whatever it was told.
const reply = ({ toolResults, body }) => {
  if (toolResults.length) return 'Done.';
  const offered = body.tools?.find(tool => tool.name === 'web_search');
  const blank = Object.fromEntries(Object.keys(offered?.parameters.properties || {}).map(name => [name, null]));
  return { toolCalls: [{ name: 'web_search', arguments: { ...blank, query: 'anything' } }] };
};
let read;
test('a limit holds in words no rule knows, and without a reading the rules decide after the user was asked', { timeout: 100_000 }, t => journey({
  entry: 'src/server.js', model: { reply, internal: { interpretation: request => read(JSON.parse(request.userText).message) } },
}, async ({ melo, model }) => {
  const { queries, endpoint } = await searchService(t);
  const search = { version: 1, search: { backend: 'http', provider: 'custom', endpoint, credentialRef: '', browserFallback: false } };
  const settings = async body => (await melo.post('/api/settings/model', body)).settings.config.interpretationSettings;
  const rows = await settings({ agentRuntime: search, interpretation: { intent: 'model', routing: 'model', restrictions: 'model' } });
  assert.deepEqual(rows.filter(row => row.value === 'model').map(row => row.family), ['intent', 'routing', 'restrictions']);
  const chatId = await melo.openChat();
  // Only a streamed turn has a window that can show a question.
  const send = async content => {
    const response = await fetch(melo.base + '/api/chat/send/stream', { method: 'POST', headers: { 'content-type': 'application/json', [LOCAL_API_TOKEN_HEADER]: melo.token }, body: JSON.stringify({ chatId, mode: 'chat', content }) });
    assert.equal(response.status, 200); await response.text();
  };
  const lastTurn = () => JSON.stringify(model.turns().at(-1).body);
  const pending = async () => { for (;;) { const { requestIds } = await melo.get('/api/tools/pending-permissions'); if (requestIds.length) return requestIds[0]; await new Promise(done => setTimeout(done, 50)); } };

  read = message => JSON.stringify({ ...READING, restrictions: OFFLINE.includes(message) ? [{ limit: 'noNetwork', quote: message, standing: false }] : [] });
  for (const text of OFFLINE) {
    assert.equal(initialTurnPolicy(text).fetchForbidden, false, 'the rules do not see this limit');
    await send(text);
    assert.equal(JSON.parse(model.turns().at(-1).toolResults[0].output).ok, false, text);
  }
  assert.deepEqual(queries, []);
  await send('And how tall is the tower');
  assert.deepEqual(queries, ['anything'], 'without a limit the same model may search');

  // The reader does not answer in time. The rules plan a search from these words, and nothing leaves before the user agrees.
  read = () => new Promise(() => {});
  const asked = send(NEWS[0]), first = await pending();
  assert.equal(queries.length, 1, 'nothing is sent while the question is open');
  await melo.post('/api/tools/permission-response', { requestId: first, granted: false });
  await asked;
  assert.equal(queries.length, 1, 'a refusal sends nothing');
  assert.equal(lastTurn().includes(GUIDANCE), true, 'the plan is the one of the rules');

  read = () => 'not a reading';
  const agreed = send(NEWS[1]);
  await melo.post('/api/tools/permission-response', { requestId: await pending(), granted: true, scope: 'task' });
  await agreed;
  assert.equal(queries.length, 2);
  assert.equal(lastTurn().includes(GUIDANCE), true);

  // Back to the default, the rules decide again and no reader is asked.
  const before = model.requests.filter(request => request.kind === 'interpretation').length;
  assert.ok((await settings({ interpretation: { intent: null, routing: null, restrictions: null } })).every(row => row.saved === null && row.value === row.default));
  read = () => assert.fail('nobody asks the reader');
  await send(NEWS[0]);
  assert.equal(queries.length, 3); assert.equal(lastTurn().includes(GUIDANCE), true);
  assert.equal(model.requests.filter(request => request.kind === 'interpretation').length, before);
})(t));
