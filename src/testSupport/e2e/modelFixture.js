// A model provider on loopback for end-to-end journeys. The product sends its
// real requests here; a journey only says what the model answers to a turn.
//
// Requests are told apart by the product's own prompts. Memory extraction, which
// accompanies ordinary turns, and the independent review of a high-risk answer get a
// valid default answer; `internal` overrides it. Any other request that is not a chat turn has kind
// `other` and fails the journey unless `internal.other` answers it, so a new
// kind of request never counts as a turn by accident.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { AGENT_LOOP_CONTRACT } from '../../../shared/agent/loopContract.js';
import { INDEPENDENT_REVIEW_RULES } from '../../../shared/agent/independentReview.js';
import { TURN_CONTEXT_HEADER, TURN_CONTEXT_USER_MARKER } from '../../../shared/agent/contextBudget.js';
import { buildReActOperatingInstructions } from '../../prompts.js';

export const FIXTURE_MODEL = 'fixture-model';
const FIXTURE_KEY = 'fixture-key';

const opening = value => String(value || '').split('\n')[0].slice(0, 60);
const KINDS = [
  ['review', opening(INDEPENDENT_REVIEW_RULES)],
  // src/memory/sessionMemory.js keeps this prompt private.
  ['memory', 'You are a memory extraction assistant.'],
  // Only sent when a kind of judgement is set to the model; the journey says what it reads.
  ['interpretation', opening(AGENT_LOOP_CONTRACT.interpretation.instructions[0])],
  ['turn', opening(buildReActOperatingInstructions())],
];
// An empty text would match every request.
if (KINDS.some(([, text]) => !text)) throw new Error('A product prompt the model fixture relies on is empty');

const INTERNAL_REPLIES = { review: JSON.stringify({ decision: 'pass', problems: [] }), memory: '[]' };

const textOf = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => part?.text || '').join('') : '';

// The product puts its context for one turn in front of the user's words.
function ownWords(text) {
  if (!text.startsWith(TURN_CONTEXT_HEADER)) return text;
  const marker = text.indexOf(TURN_CONTEXT_USER_MARKER, TURN_CONTEXT_HEADER.length);
  return marker < 0 ? text : text.slice(marker + TURN_CONTEXT_USER_MARKER.length).trim();
}

/** One provider request in a shape that does not depend on the wire protocol. */
export function readModelRequest(path, body) {
  const responses = path.endsWith('/responses');
  const rows = (responses ? body.input : body.messages) || [];
  const list = Array.isArray(rows) ? rows : [{ role: 'user', content: rows }];
  const instructions = responses ? String(body.instructions || '')
    : list.filter(row => row.role === 'system' || row.role === 'developer').map(row => textOf(row.content)).join('\n');
  const kind = KINDS.find(([, text]) => instructions.includes(text))?.[0] || 'other';
  return {
    kind, protocol: responses ? 'responses' : 'chat-completions', instructions, body,
    userText: ownWords(textOf(list.findLast(row => row.role === 'user')?.content)),
    // Tools the provider runs itself, such as web search, have a type and no name.
    tools: (body.tools || []).map(tool => tool.name || tool.function?.name || tool.type),
    toolResults: list.filter(row => row.type === 'function_call_output' || row.role === 'tool')
      .map(row => ({ id: row.call_id || row.tool_call_id, output: textOf(row.output ?? row.content) })),
  };
}

// A reply is a string, `{ toolCalls: [{ name, arguments }], text? }` (`text` written before the calls), or
// `{ stream: [text | promise, …] }`: a promise holds the stream where it stands.
// `{ status, error }` refuses the request the way a provider does.
function normalizeReply(reply) {
  if (typeof reply === 'string') return { parts: [reply], calls: [] };
  if (Array.isArray(reply?.stream)) return { parts: reply.stream, calls: [] };
  if (Array.isArray(reply?.toolCalls)) return { parts: reply.text ? [reply.text] : [], calls: reply.toolCalls };
  throw new TypeError('A fixture reply is a string, { toolCalls }, { stream } or { status }');
}

async function send(response, request, reply, serial) {
  if (reply?.status) return void response.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'refused by the fixture', ...reply.error } }));
  const { parts, calls } = normalizeReply(reply);
  const toolCalls = calls.map((call, index) => ({ id: call.id || `call-${serial}-${index}`, name: call.name, arguments: JSON.stringify(call.arguments ?? {}) }));
  const responses = request.protocol === 'responses', streaming = request.body.stream === true;
  const event = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
  response.writeHead(200, { 'content-type': streaming ? 'text/event-stream' : 'application/json' });
  if (streaming) response.flushHeaders();
  let text = '';
  for (const part of parts) {
    if (typeof part !== 'string') { await part; continue; }
    text += part;
    if (streaming) event(responses ? { type: 'response.output_text.delta', delta: part } : { choices: [{ index: 0, delta: { content: part } }] });
  }
  if (responses) {
    const output = [...(text || !toolCalls.length ? [{ type: 'message', role: 'assistant', id: `message-${serial}`, status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }] : []),
      ...toolCalls.map(call => ({ type: 'function_call', id: `item-${call.id}`, call_id: call.id, name: call.name, arguments: call.arguments, status: 'completed' }))];
    const result = { id: `response-${serial}`, model: request.body.model, status: 'completed', output };
    if (streaming) event({ type: 'response.completed', response: result });
    response.end(streaming ? undefined : JSON.stringify(result));
    return;
  }
  const native = toolCalls.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } }));
  const finish = native.length ? 'tool_calls' : 'stop';
  if (streaming) {
    event({ choices: [{ index: 0, delta: native.length ? { tool_calls: native } : {}, finish_reason: finish }] });
    response.end('data: [DONE]\n\n');
  } else {
    response.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: text || (native.length ? null : ''), ...(native.length ? { tool_calls: native } : {}) }, finish_reason: finish }] }));
  }
}

/** `reply(request, turns)` answers a turn; `turns` counts the turn requests so far, this one included. */
export async function startModelFixture({ reply = () => 'OK', internal = {} } = {}) {
  const requests = [], errors = [];
  let serial = 0;
  const server = createServer(async (incoming, response) => {
    // A cancelled turn closes its connection; the held stream must not keep writing to it.
    response.on('error', () => {});
    try {
      let raw = '';
      for await (const chunk of incoming) raw += chunk;
      const path = new URL(incoming.url, 'http://fixture').pathname;
      if (incoming.method === 'GET' && path.endsWith('/models')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: FIXTURE_MODEL }] }));
        return;
      }
      if (incoming.method !== 'POST' || !/\/(?:responses|chat\/completions)$/.test(path)) throw new Error(`Unexpected provider request ${incoming.method} ${path}`);
      const request = readModelRequest(path, JSON.parse(raw));
      requests.push(request);
      const answer = request.kind === 'turn' ? await reply(request, requests.filter(row => row.kind === 'turn').length)
        : await (internal[request.kind]?.(request) ?? INTERNAL_REPLIES[request.kind]);
      if (answer === undefined && request.kind === 'other') throw new Error(`Unexpected internal request: ${opening(request.instructions)}`);
      await send(response, request, answer, ++serial);
    } catch (error) {
      errors.push(error);
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  return {
    baseUrl, requests, errors,
    turns: () => requests.filter(request => request.kind === 'turn'),
    /** `config.json` of an installation that already uses this provider. `chatgpt` is a ChatGPT login, which startMelo has to be given as well.
     *  `capabilities` is what a loaded model list says about the model; it is kept with a saved connection. */
    config(apiProtocol = 'responses', capabilities) {
      const config = apiProtocol === 'chatgpt' ? { authMode: 'codex', baseUrl } : { authMode: 'api-key', apiProtocol, toolCalling: 'native', apiKey: FIXTURE_KEY, model: FIXTURE_MODEL, baseUrl, conversationModelSelected: true };
      if (!capabilities) return config;
      const id = 'fixture', profile = { ...config, id, providerId: 'custom', name: 'Fixture', model: FIXTURE_MODEL, models: [FIXTURE_MODEL], modelMetadata: { [FIXTURE_MODEL]: capabilities }, revision: 1 };
      return { ...config, model: FIXTURE_MODEL, activeLlmProfileId: id, llmProfiles: { [id]: profile } };
    },
    async close() { server.closeAllConnections(); await new Promise(done => server.close(done)); },
  };
}
