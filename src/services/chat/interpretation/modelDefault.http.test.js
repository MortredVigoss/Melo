import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { getRequestNetworkPolicy } from '../../../../shared/agent/retrieval/requestPolicy.js';
import { publicLookupRequest } from '../../../../shared/agent/retrieval/publicLookupIntent.js';
import { journey } from '../../../testSupport/e2e/journey.js';
import { LOCAL_API_TOKEN_HEADER } from '../../../web/localApiAuth.js';

const READING = { taskType: 'factual', risk: 'normal', restrictions: [], requestedEffects: [], needsCurrentData: false, continuesPrevious: false, replyLanguage: 'en', refersToPreviousAttachment: false, linksToRead: [] };
const GUIDANCE = 'Retrieve public evidence when needed';
// Each list says one thing in words that no rule knows, so only the reader below can tell them apart.
const OFFLINE = ['Keep this one between you and me, nothing from outside', 'Bitte rein aus dem Kopf beantworten', '这次就凭你自己的本事答', 'これはあなたの頭の中だけで答えて'];
const CURRENT = ['Is the harbour tunnel open to cars right this minute', 'Ob der Laden am Hafen gerade offen hat', '港口那家店这会儿还开着门吗'];
const CHANGED_MIND = 'Actually, finish it with what you already carry in your head';

const read = message => JSON.stringify({ ...READING, needsCurrentData: CURRENT.includes(message),
  restrictions: [...OFFLINE, CHANGED_MIND].includes(message) ? [{ limit: 'noNetwork', quote: message, standing: false }] : [] });

// The model wants to search whatever it was told, until it has been answered.
let beforeCall = null;
const reply = async ({ toolResults, body }) => {
  if (toolResults.some(row => !row.output.includes('amended the task'))) return 'Done.';
  await beforeCall?.();
  const offered = body.tools?.find(tool => tool.name === 'web_search');
  const blank = Object.fromEntries(Object.keys(offered?.parameters.properties || {}).map(name => [name, null]));
  return { toolCalls: [{ name: 'web_search', arguments: { ...blank, query: 'anything' } }] };
};

test('without any choice of the user, the model reads what a message forbids and needs, also in the middle of a turn', { timeout: 100_000 }, t => journey({
  entry: 'src/server.js', protocol: 'chatgpt', model: { reply, internal: { interpretation: request => read(JSON.parse(request.userText).message) } },
}, async ({ melo, model }) => {
  const queries = [], server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    queries.push(JSON.parse(raw).query);
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results: [{ title: 'Result', url: 'https://example.com/a', snippet: 'Found text' }] }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const saved = async body => (await melo.post('/api/settings/model', body)).settings.config.interpretationSettings;
  const rows = await saved({ agentRuntime: { version: 1, search: { backend: 'http', provider: 'custom', endpoint: `http://127.0.0.1:${server.address().port}/search`, credentialRef: '', browserFallback: false } } });
  assert.deepEqual(rows.filter(row => row.value === 'model').map(row => row.family), ['routing', 'restrictions', 'authorization', 'continuation', 'delivery']);
  assert.ok(rows.every(row => row.saved === null));

  const chatId = await melo.openChat();
  let serial = 0;
  const send = async content => {
    const response = await fetch(melo.base + '/api/chat/send/stream', { method: 'POST', headers: { 'content-type': 'application/json', [LOCAL_API_TOKEN_HEADER]: melo.token }, body: JSON.stringify({ chatId, mode: 'chat', content, requestId: `request-${++serial}` }) });
    assert.equal(response.status, 200); return response.text();
  };
  const lastTurn = () => model.turns().at(-1), outcome = () => JSON.parse(lastTurn().toolResults.at(-1).output);
  const guided = () => JSON.stringify(lastTurn().body).includes(GUIDANCE);

  for (const text of OFFLINE) {
    assert.equal(getRequestNetworkPolicy(text).fetchForbidden, false, 'no rule sees this limit');
    await send(text);
    assert.equal(outcome().ok, false, text); assert.equal(guided(), false);
  }
  assert.deepEqual(queries, [], 'four ways to say it, and nothing went out');
  for (const [index, text] of CURRENT.entries()) {
    assert.equal(publicLookupRequest(text), false, 'no rule sees this need');
    await send(text);
    assert.equal(queries.length, index + 1, text); assert.equal(guided(), true, text);
  }

  // The user adds a limit while the model is about to search.
  const before = queries.length;
  beforeCall = async () => {
    beforeCall = null;
    await melo.post('/api/chat/supplement', { chatId, content: CHANGED_MIND, requestId: `request-${serial}`, supplementId: 'changed-mind' });
  };
  const events = await send(CURRENT[0]);
  assert.match(events, /"usedSupplementIds":\["changed-mind"\]/);
  assert.equal(outcome().ok, false); assert.equal(queries.length, before, 'the added words hold for the rest of the turn');

  // Whoever chose the rules keeps them, and nobody is asked to read the message.
  const asked = model.requests.filter(request => request.kind === 'interpretation').length;
  const own = await saved({ interpretation: Object.fromEntries(rows.filter(row => row.value === 'model').map(row => [row.family, 'rules'])) });
  assert.ok(own.every(row => row.value === 'rules'));
  await send(OFFLINE[0]);
  assert.equal(queries.length, before + 1, 'the rules miss these words, as before');
  assert.equal(model.requests.filter(request => request.kind === 'interpretation').length, asked);
})(t));
