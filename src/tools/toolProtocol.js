import { booleanSetting, toolCallingOverride } from '../../shared/agent/runtimeBehavior.js';
// Protocol adapter layer for function calling (design audit 2026-10-17, E1).
//
// One protocol-neutral intermediate representation (IR) of a tool turn:
//
//   assistant turn  { role:'assistant', text, toolCalls:[{ id, name, arguments }] }
//   results turn    { role:'tool',      toolResults:[{ callId, name, output }], images?:[{ callId, name, text, dataUrl }] }
//
// `images` (web_screenshot) are tool outputs the model should look at. They
// are transient: the loop appends one extra user message carrying the image
// parts after the results message (`toolImagesMessage`), the XML protocol
// skips it, and `buildToolChainRecord` never persists it (no base64 in
// history).
//
// `name` is the wire function name the model saw (`functionName(tool.id)`),
// `arguments` is the raw JSON string the model produced and `output` is the
// model-facing JSON string from `toolOutput()`. The adapters below turn the IR
// into each provider's request shape and parse each provider's reply back into
// the IR. The loop message list keeps one message per IR turn:
//
//   responses        { role:'assistant', content, responseItems }            (byte-identical to the pre-E1 chain)
//                    { role:'user', content:'', isToolResult, functionCallOutputs }
//   anthropic /      { role:'assistant', content, toolCalls:[{ id, name, arguments, raw? }] }
//   chat-completions { role:'user', content:'', isToolResult, toolResults:[{ callId, name, output }] }
//   xml              plain text messages (parser.js)
//   (any native)     { role:'user', isToolResult, toolImages:[{ callId, name }],
//                      content:[{ type:'text', text }, { type:'image_url', image_url:{ url:dataUrl, detail:'low' } }] }
//                    — only when a result carried an image; the transports already render
//                    `image_url` parts as input_image (Responses), image blocks (Anthropic)
//                    or image_url parts (chat-completions).
//
// Pure module: no I/O, no registry access, no request-scope reads except the
// optional `env` passed to `resolveToolProtocol`.
import { formatToolResultsMessage } from './parser.js';
import { redactSecretsInText } from './secretRedaction.js';

const RESPONSES_HOSTS = /^api\.openai\.com$/i;
const ANTHROPIC_HOSTS = /^api\.anthropic\.com$/i;

function hostOf(baseUrl) {
  try { return new URL(String(baseUrl || '')).hostname; } catch { return ''; }
}

/**
 * Decide which tool protocol a connection speaks.
 *
 *   - `toolCalling:'legacy'`                        → 'xml' (always wins)
 *   - Codex OAuth / `apiProtocol:'responses'` /
 *     api.openai.com with a non-local auth mode    → 'responses'
 *   - `apiProtocol:'anthropic'` / api.anthropic.com → 'anthropic'
 *   - chat-completions (DeepSeek / Qwen / Ollama / local, anything else)
 *                                                  → 'chat-completions' only when opted in
 *                                                    (`toolCalling:'native'` or env MELO_CHAT_TOOLS=1),
 *                                                    otherwise 'xml' (default: local-model quality varies)
 *
 * The audio / realtime / gpt-3.5 exclusion from the old boolean is kept for the
 * OpenAI host so those models stay on the XML protocol.
 */
export function resolveToolProtocol(config = {}, env = {}) {
  const mode = toolCallingOverride(env) || config.toolCalling;
  if (mode === 'legacy' || booleanSetting(mode) === false) return 'xml';
  if (config.authMode === 'codex' || config.apiProtocol === 'responses') return 'responses';
  const host = hostOf(config.baseUrl);
  if (config.apiProtocol === 'anthropic' || (!config.apiProtocol && ANTHROPIC_HOSTS.test(host))) return 'anthropic';
  if (config.modelCapabilities?.[config.model]?.tools === false) return 'xml';
  if (config.authMode !== 'local' && RESPONSES_HOSTS.test(host)) return 'responses';
  const optedIn = mode === 'native' || booleanSetting(mode) === true || booleanSetting(env?.MELO_CHAT_TOOLS) === true;
  return optedIn ? 'chat-completions' : 'xml';
}

// ─── Definitions ─────────────────────────────────────────────────────────────

/**
 * Render compiled tools (`compileFunctionTool`) into the definition shape of
 * one protocol. Responses keeps the strict schema; Anthropic and
 * chat-completions receive the original (loose) schema because those
 * providers do not enforce strict mode and local models routinely omit
 * optional fields.
 */
export function toolDefinitionsForProtocol(compiledTools = [], protocol) {
  if (protocol === 'xml') return [];
  return compiledTools.map(entry => {
    const strict = entry.definition;
    const loose = entry.looseDefinition || strict;
    if (protocol === 'responses') return bindDefinition(strict, entry.tool);
    if (protocol === 'anthropic') return bindDefinition({ name: loose.name, description: loose.description, input_schema: loose.parameters }, entry.tool);
    if (protocol === 'chat-completions') return bindDefinition({ type: 'function', function: { name: loose.name, description: loose.description, parameters: loose.parameters } }, entry.tool);
    throw new Error(`Unknown tool protocol: ${protocol}`);
  });
}

// A provider name can be an alias or a hash. Keep the declaration for
// authorization without serializing it into the request or the trace.
const declarations = new WeakMap();
export const toolForDefinition = definition => declarations.get(definition);
function bindDefinition(definition, tool) {
  if (tool) declarations.set(definition,tool);
  return definition;
}

/** Apply Anthropic's prompt-cache breakpoint to the last tool definition. */
export function withAnthropicToolCache(tools = [], breakpoint = { type: 'ephemeral' }) {
  if (!tools.length) return tools;
  return tools.map((tool, index) => index === tools.length - 1
    ? bindDefinition({ ...tool, cache_control: breakpoint }, toolForDefinition(tool))
    : tool);
}

// ─── Parsing provider replies into the IR ────────────────────────────────────

function argumentString(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '{}';
  try { return JSON.stringify(value); } catch { return ''; }
}

// Reject ambiguous batches before the first call can reach authorization.
// Missing chat IDs are handled by the adapter's session-unique allocator.
function checkIds(ids) {
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) {
      throw new Error('Missing or duplicate function call_id. No calls in this batch were executed.');
    }
    seen.add(id);
  }
}
// Only protocol envelopes have completion semantics. A user's function
// arguments or returned document can legitimately contain these same keys.
export function conflictsWithCompletion(record, progress = false) {
  return !record || typeof record !== 'object' || Array.isArray(record) ||
    record.error != null || record.incomplete_details != null ||
    (Object.hasOwn(record,'status') && record.status !== 'completed' &&
      !(progress && (record.status === 'in_progress' || record.status === 'queued')));
}

export function assertChatReceipts(body, streaming = false) {
  const rows = body?.choices ?? [];
  const valid = (row, progress) => {
    if (conflictsWithCompletion(row,progress)) throw new Error('Provider response incomplete or conflicting. No tool calls were executed.');
  };
  if (!Array.isArray(rows)) throw new Error('Invalid Chat Completions choices.');
  valid(body, streaming && !rows.some(row=>row?.finish_reason));
  for (const row of rows) {
    const progress = streaming && !row?.finish_reason;
    valid(row,progress);
    for (const message of [row.message,row.delta]) {
      if (message==null) continue;
      valid(message,progress);
      if (message.tool_calls==null) continue;
      if (!Array.isArray(message.tool_calls)) throw new Error('Invalid tool calls.');
      for (const tool of message.tool_calls) {
        valid(tool,progress);
        if (tool.function!=null) valid(tool.function,progress);
      }
    }
  }
}

export function assertWireArguments(calls) {
  for (const call of calls) {
    const fn = call?.type === 'function_call' ? call : call?.function;
    const raw = fn?.arguments;
    if (conflictsWithCompletion(call) || conflictsWithCompletion(fn) || typeof fn?.name !== 'string' || !fn.name.trim() || typeof raw !== 'string' || raw.length > 256 * 1024)
      throw new Error('Invalid tool arguments. No calls in this batch were executed.');
    let value;
    try { value = raw.trim() ? JSON.parse(raw) : {}; } catch { /* truncated JSON */ }
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid tool arguments. No calls in this batch were executed.');
  }
}

// A tool block is provisional until its enclosing reply confirms it.
// The transport and the tool admission boundary both use this contract.
export function assertResponsesOutput(items) {
  if (!Array.isArray(items) || items.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw new Error('Invalid Responses output collection.');
  }
  checkIds(items.filter(item => item.type === 'function_call').map(item => item.call_id));
  // An absent per-item status is supported by compatible providers. Any
  // supplied value must positively confirm completion before batch admission.
  if (items.some(item => item.type === 'function_call' && conflictsWithCompletion(item))) {
    throw new Error('Responses contains an unfinished function call.');
  }
}

export function assertAnthropicCompletion(content, reason, allowTools) {
  if (!['end_turn', 'stop_sequence', 'tool_use'].includes(reason)) {
    throw new Error(`模型未完成回复（${String(reason || '缺少结束状态').slice(0, 60)}）。`);
  }
  if (!Array.isArray(content) || content.some(block => !block || typeof block !== 'object' || Array.isArray(block)))
    throw new Error('模型回复缺少内容块。');
  const calls = content.filter(block => block?.type === 'tool_use');
  checkIds(calls.map(item=>item.id));
  if (calls.length && !allowTools) throw new Error('模型返回了未请求的工具调用。');
  if ((reason === 'tool_use') !== (calls.length > 0)) throw new Error('模型工具内容和结束状态不一致，未执行。');
  for (const { name, input } of calls) {
    if (typeof name !== 'string' || !name.trim() || !input || typeof input !== 'object' ||
        Array.isArray(input) || JSON.stringify(input).length > 256 * 1024) {
      throw new Error('模型工具名称或参数无效，未执行。');
    }
  }
}

/**
 * Parse a provider reply object into `{ text, toolCalls:[{ id, name, arguments, raw }] }`.
 * Throws when the reply does not carry the requested protocol.
 */
export function parseAssistantResponse(raw, protocol, { synthesizeId } = {}) {
  if (!raw || typeof raw !== 'object' || raw.protocol !== protocol) throw new Error('Invalid model tool response.');
  const text = typeof raw.text === 'string' ? raw.text : '';
  // Bug audit T12: some local chat-completions servers omit `tool_calls[].id`;
  // a missing id gets `call_<n>` (the caller may supply a session-unique
  // generator) instead of failing the whole turn.
  const idFor = (id, index) => (typeof id === 'string' && id ? id : typeof synthesizeId === 'function' ? synthesizeId(index) : `call_${index + 1}`);
  if (protocol === 'responses') {
    assertResponsesOutput(raw.responseItems);
    const toolCalls = raw.responseItems.filter(item => item?.type === 'function_call')
      .map(item => ({ id: item.call_id, name: item.name, arguments: argumentString(item.arguments), raw: item }));
    return { text, toolCalls, responseItems: raw.responseItems };
  }
  if (protocol === 'chat-completions') {
    const message = raw.message && typeof raw.message === 'object' ? raw.message : null;
    if (!message) throw new Error('Invalid model tool response.');
    if (message.tool_calls != null && (!Array.isArray(message.tool_calls) ||
        message.tool_calls.some(call=>!call || (call.type && call.type !== 'function'))))
      throw new Error('Invalid model tool response.');
    const toolCalls = (Array.isArray(message.tool_calls) ? message.tool_calls : [])
      .filter(item => item && (item.type === 'function' || !item.type))
      .map((item, index) => {
        const id = idFor(item.id, index);
        return { id, name: item.function?.name, arguments: argumentString(item.function?.arguments), raw: item.id === id ? item : { ...item, id } };
      });
    checkIds(toolCalls.map(call=>call.id));
    return { text, toolCalls, message };
  }
  if (protocol === 'anthropic') {
    assertAnthropicCompletion(raw.content, raw.stopReason, true);
    const toolCalls = raw.content.filter(block => block?.type === 'tool_use')
      .map(block => ({ id: block.id, name: block.name, arguments: argumentString(block.input), raw: block }));
    return { text, toolCalls, content: raw.content };
  }
  throw new Error(`Unknown tool protocol: ${protocol}`);
}

// ─── Tool images (transient, never persisted) ────────────────────────────────

export const MAX_TOOL_IMAGES_PER_TURN = 4;
// ≈450 KB of base64 per image; web_screenshot encodes to ≤400 KB JPEG.
export const MAX_TOOL_IMAGE_DATA_CHARS = 600_000;
const IMAGE_DATA_URL = /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;

/**
 * Bound and validate the images of one tool turn: JPEG/PNG/WebP/GIF data
 * URLs only, at most MAX_TOOL_IMAGES_PER_TURN, each under the size cap.
 */
export function normalizeToolImages(images = []) {
  const out = [];
  for (const image of Array.isArray(images) ? images : []) {
    const dataUrl = typeof image?.dataUrl === 'string' ? image.dataUrl : '';
    if (!dataUrl || dataUrl.length > MAX_TOOL_IMAGE_DATA_CHARS || !IMAGE_DATA_URL.test(dataUrl)) continue;
    const name = String(image.name || 'tool');
    out.push({ callId: String(image.callId || ''), name, text: String(image.text || `[${name} image]`).slice(0, 300), dataUrl,
      detail: image.detail === 'high' ? 'high' : 'low' });
    if (out.length >= MAX_TOOL_IMAGES_PER_TURN) break;
  }
  return out;
}

/**
 * The loop message that shows tool images to the model, or `null` when the
 * protocol cannot carry images (xml) or there are none. Marked
 * `isToolResult` so it is never mistaken for the user's latest input.
 */
export function toolImagesMessage(images = [], protocol) {
  const list = normalizeToolImages(images);
  if (!list.length || protocol === 'xml') return null;
  const content = list.flatMap(image => [
    { type: 'text', text: image.text },
    { type: 'image_url', image_url: { url: image.dataUrl, detail: image.detail } },
  ]);
  return { role: 'user', content, isToolResult: true, toolImages: list.map(({ callId, name, text }) => ({ callId, name, text })) };
}

/** Text-only form of a tool-images message (older images are condensed to this). */
export function condenseToolImagesMessage(message) {
  if (!message?.toolImages) return message;
  const text = message.toolImages.map(image => `${image.text} (image no longer attached)`).join('\n');
  return { role: 'user', content: text, isToolResult: true, toolImages: message.toolImages.map(image => ({ ...image })), toolImagesCondensed: true };
}

// ─── Loop messages ───────────────────────────────────────────────────────────

export function isToolProtocolMessage(message) {
  if (!message || typeof message !== 'object') return false;
  return (message.role === 'assistant' && Array.isArray(message.toolCalls))
    || (message.isToolResult === true && Array.isArray(message.toolResults));
}

/**
 * Build the loop messages for one IR turn in the given protocol: assistant
 * turn, results turn and — only when the turn carries `images` on a native
 * protocol — a third user message with the image parts.
 */
export function toLoopMessages(turn, protocol, options = {}) {
  const messages = toLoopMessagesCore(turn, protocol, options);
  const imagesMessage = toolImagesMessage(turn?.images, protocol);
  return imagesMessage ? [...messages, imagesMessage] : messages;
}

function toLoopMessagesCore({ text = '', toolCalls = [], toolResults = [] }, protocol, { responseItems } = {}) {
  if (protocol === 'responses') {
    const items = Array.isArray(responseItems) ? responseItems : [
      ...(text ? [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }] : []),
      ...toolCalls.map(call => ({ type: 'function_call', call_id: call.id, name: call.name, arguments: call.arguments })),
    ];
    return [
      { role: 'assistant', content: text, responseItems: items },
      { role: 'user', content: '', isToolResult: true,
        functionCallOutputs: toolResults.map(result => ({ type: 'function_call_output', call_id: result.callId, output: result.output })) },
    ];
  }
  if (protocol === 'anthropic' || protocol === 'chat-completions') {
    return [
      { role: 'assistant', content: text, toolCalls: toolCalls.map(call => ({ id: call.id, name: call.name, arguments: call.arguments, ...(call.raw ? { raw: call.raw } : {}) })) },
      { role: 'user', content: '', isToolResult: true, toolResults: toolResults.map(result => ({ callId: result.callId, name: result.name, output: result.output })) },
    ];
  }
  if (protocol === 'xml') {
    const blocks = toolCalls.map(call => {
      let args = {};
      try { args = JSON.parse(call.arguments || '{}'); } catch { args = {}; }
      return `<tool_call>\n${JSON.stringify({ id: call.id, name: call.name, arguments: args })}\n</tool_call>`;
    });
    const pairs = toolResults.map(result => {
      let parsed = {};
      try { parsed = JSON.parse(result.output || '{}'); } catch { parsed = { ok: false, output: result.output }; }
      return { call: { id: result.callId, name: result.name || '' }, result: { ok: parsed.ok === true, status: parsed.status, code: parsed.code, error: parsed.error, output: String(parsed.output ?? '') } };
    });
    return [
      { role: 'assistant', content: [text, ...blocks].filter(Boolean).join('\n') },
      { role: 'user', content: formatToolResultsMessage(pairs), isToolResult: true },
    ];
  }
  throw new Error(`Unknown tool protocol: ${protocol}`);
}

function parseArguments(call) {
  try {
    const parsed = JSON.parse(call.arguments || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

/**
 * Render one IR loop message (assistant-with-toolCalls or tool results) into
 * the provider's request messages. Returns `null` for ordinary messages so
 * callers can fall back to their normal content handling.
 */
export function renderToolMessage(message, protocol) {
  if (!isToolProtocolMessage(message)) return null;
  const text = typeof message.content === 'string' ? message.content : '';
  if (protocol === 'chat-completions') {
    if (message.role === 'assistant') {
      // Echo the assistant message exactly as received (`raw`), falling back
      // to a synthesized tool_call for rebuilt history. Bug audit T13: a
      // tool-call-only turn echoes `content: null` (strict gateways reject
      // `""`), and `raw` entries missing an id get the IR id back.
      return [{ role: 'assistant', content: text || null,
        tool_calls: message.toolCalls.map(call => {
          if (call.raw && typeof call.raw === 'object') return call.raw.id ? call.raw : { ...call.raw, id: call.id };
          return { id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } };
        }) }];
    }
    // T13: strict gateways also want the function `name` on tool messages.
    return message.toolResults.map(result => ({ role: 'tool', tool_call_id: result.callId, ...(result.name ? { name: result.name } : {}), content: result.output }));
  }
  if (protocol === 'anthropic') {
    if (message.role === 'assistant') {
      return [{ role: 'assistant', content: [
        ...(text.trim() ? [{ type: 'text', text }] : []),
        ...message.toolCalls.map(call => ({ type: 'tool_use', id: call.id, name: call.name,
          input: call.raw?.input && typeof call.raw.input === 'object' && !Array.isArray(call.raw.input) ? call.raw.input : parseArguments(call) })),
      ] }];
    }
    return [{ role: 'user', content: message.toolResults.map(result => ({ type: 'tool_result', tool_use_id: result.callId, content: result.output })) }];
  }
  if (protocol === 'responses' || protocol === 'xml') {
    // Re-render through the IR so a chain recorded by another protocol can
    // continue here.
    const ir = message.role === 'assistant'
      ? { text, toolCalls: message.toolCalls, toolResults: [] }
      : { text: '', toolCalls: [], toolResults: message.toolResults };
    const [assistant, results] = toLoopMessages(ir, protocol);
    return [message.role === 'assistant' ? assistant : results];
  }
  throw new Error(`Unknown tool protocol: ${protocol}`);
}

/** Render a whole loop message list for one protocol (plain messages pass through). */
export function toRequestMessages(messages = [], protocol) {
  return messages.flatMap(message => renderToolMessage(message, protocol) || [message]);
}

// ─── Persistence (protocol-neutral tool chain on the assistant message) ──────

const TOOL_CHAIN_VERSION = 1;
const DEFAULT_CHAIN_OUTPUT_CHARS = 1500;
const DEFAULT_CHAIN_ARG_CHARS = 2000;
const DEFAULT_CHAIN_MAX_CHARS = 24000;
const CHAIN_TRUNCATED = '\n[Earlier tool output condensed for history; call the tool again for the full result.]';

function truncateOutput(output, maxChars) {
  const raw = String(output ?? '');
  if (raw.length <= maxChars) return raw;
  try {
    const parsed = JSON.parse(raw);
    const text = String(parsed.output ?? '');
    return JSON.stringify({ ...parsed, output: text.slice(0, Math.max(0, maxChars - 200)) + CHAIN_TRUNCATED });
  } catch {
    return raw.slice(0, maxChars) + CHAIN_TRUNCATED;
  }
}

/**
 * Bounded IR of every tool turn of one reply, persisted on the assistant
 * message (`metadata.toolChain`) so the chain can be rebuilt for any protocol
 * later. Arguments are expected to be redacted by the caller. Call ids stay
 * inside the chat that produced them. Turn `images` (tool screenshots) are
 * dropped here on purpose: persisted history never carries base64 image data.
 */
export function buildToolChainRecord(turns = [], { protocol, maxOutputChars = DEFAULT_CHAIN_OUTPUT_CHARS, maxArgChars = DEFAULT_CHAIN_ARG_CHARS, maxChars = DEFAULT_CHAIN_MAX_CHARS } = {}) {
  const rendered = turns.map(turn => ({
    text: String(turn.text ?? '').slice(0, 4000),
    toolCalls: (turn.toolCalls || []).map(call => {
      const args = argumentString(call.arguments);
      return { id: String(call.id), name: String(call.name), arguments: args.length > maxArgChars ? '{}' : args };
    }),
    // Bug audit T6: persisted outputs get the same value-level secret
    // redaction as the records (the model-facing loop copy stays intact).
    toolResults: (turn.toolResults || []).map(result => ({ callId: String(result.callId), name: String(result.name || ''), output: redactSecretsInText(truncateOutput(result.output, maxOutputChars)) })),
  }));
  // Oldest turns are dropped first when the whole record would be too large.
  let kept = rendered;
  while (kept.length > 1 && JSON.stringify(kept).length > maxChars) kept = kept.slice(1);
  if (kept.length === 1 && JSON.stringify(kept).length > maxChars) {
    kept = [{ ...kept[0], toolResults: kept[0].toolResults.map(result => ({ ...result, output: truncateOutput(result.output, 300) })) }];
  }
  return { version: TOOL_CHAIN_VERSION, protocol: protocol || 'unknown', turns: kept, truncated: kept.length !== rendered.length };
}

// Call ids a provider accepts when a chain is replayed to it. Anthropic and
// the Responses API validate the characters; everything else is permissive.
const SAFE_CALL_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Rebuild loop messages for `protocol` from a persisted tool chain record.
 *
 * Bug audit T18: ids inside a persisted chain are only unique per turn —
 * the XML protocol lets the model number its calls `call_001` in every
 * turn and T12 synthesizes `call_<n>` per loop — and every reply's chain
 * starts over, so replaying several replies verbatim repeats ids. Providers
 * that validate ids (Anthropic tool_use ids, Responses call_ids) reject
 * duplicates or odd characters. When an id repeats inside the chain,
 * collides with an id already replayed (`seenIds`, shared across the
 * history being built) or is malformed, every call of this chain gets a
 * fresh id derived from `idPrefix`; results follow their call. Chains with
 * unique well-formed ids keep them. Final ids are added to `seenIds`.
 */
export function toolChainToMessages(toolChain, protocol, { idPrefix = 'replay', seenIds = null } = {}) {
  if (!toolChain || !Array.isArray(toolChain.turns)) return [];
  const ids = toolChain.turns.flatMap(turn => (turn.toolCalls || []).map(call => String(call.id)));
  const seen = seenIds instanceof Set ? seenIds : null;
  const needsRemap = new Set(ids).size !== ids.length || ids.some(id => !SAFE_CALL_ID.test(id) || seen?.has(id));
  let sequence = 0;
  const safePrefix = String(idPrefix || 'replay').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'replay';
  return toolChain.turns.flatMap((turn, turnIndex) => {
    const remap = new Map();
    if (needsRemap) {
      for (const call of turn.toolCalls || []) {
        let id;
        do { id = `${safePrefix}_${turnIndex + 1}_${++sequence}`; } while (seen?.has(id));
        remap.set(String(call.id), id);
      }
    }
    const idOf = id => remap.get(String(id)) || String(id);
    for (const call of turn.toolCalls || []) seen?.add(idOf(call.id));
    return toLoopMessages({
      text: String(turn.text ?? ''),
      toolCalls: (turn.toolCalls || []).map(call => ({ id: idOf(call.id), name: String(call.name), arguments: argumentString(call.arguments) })),
      toolResults: (turn.toolResults || []).map(result => ({ callId: idOf(result.callId), name: String(result.name || ''), output: String(result.output ?? '') })),
    }, protocol);
  });
}
