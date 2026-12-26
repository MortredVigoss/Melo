import { compileFunctionTool } from './functionSchema.js';
import { toolCodeHint } from './toolResult.js';
import { parseModelResponse, formatToolResult, _shouldEmitEvidenceTrail } from './parser.js';
import { resolveToolProtocol, toolDefinitionsForProtocol, parseAssistantResponse, toLoopMessages, toolImagesMessage, normalizeToolImages, condenseToolImagesMessage } from './toolProtocol.js';
import { requestEnvironment } from '../runtime/requestScope.js';
import { AGENT_LOOP_CONTRACT } from '../runtime/agentLoopContract.js';
import { estimateTextTokens } from '../memory/tokenEstimate.js';

// Per-response call limit, envelope truncation and condensation texts are
// shared with the iPhone loop (shared/protocol/agent-loop.json).
const RESULT_CONTRACT = AGENT_LOOP_CONTRACT.toolResult;
export const MAX_FUNCTION_CALLS_PER_RESPONSE = AGENT_LOOP_CONTRACT.loop.maxCallsPerResponse;

// Protocol adapter (design audit E1): the old boolean is now derived from the
// resolved protocol. `supportsResponsesFunctions` keeps its historical meaning
// ("this connection speaks the OpenAI Responses function protocol").
export function supportsResponsesFunctions(config = {}) {
  return resolveToolProtocol(config, requestEnvironment()) === 'responses';
}

/** Resolved tool protocol for a connection: 'responses' | 'chat-completions' | 'anthropic' | 'xml'. */
export function toolProtocolFor(config = {}) {
  return resolveToolProtocol(config, requestEnvironment());
}

export function modelReplyText(reply) {
  return typeof reply === 'string' ? reply : typeof reply?.text === 'string' ? reply.text : '';
}

function toolOutput(result, maxOutputChars) {
  const raw = String(result.output ?? '');
  const status = result.status || (result.ok === true ? 'ok' : 'error');
  const code = result.code || (status === 'error' ? String(result.error || 'UNKNOWN').slice(0, 64) : undefined);
  const hint = toolCodeHint(code);
  return JSON.stringify({ ok: result.ok === true, status,
    ...(code ? { code, ...(status === 'error' ? { error: code } : {}) } : {}),
    output: raw.length > maxOutputChars ? raw.slice(0, maxOutputChars) + RESULT_CONTRACT.truncatedMarker : raw,
    ...(hint ? { hint } : {}),
    ...(result.meta?.detail ? { detail: String(result.meta.detail).slice(0, RESULT_CONTRACT.detailMaxChars) } : {}),
    ...(_shouldEmitEvidenceTrail(result) ? { evidenceTrail: result.evidenceTrail.slice(0, 20).map(item => ({
      tier: String(item?.tier || '').slice(0, 100), outcome: String(item?.outcome || '').slice(0, 100),
      ...(item?.reason ? { reason: String(item.reason).slice(0, 300) } : {}),
      ...(Number.isFinite(item?.latencyMs) ? { latencyMs: item.latencyMs } : {}),
    })) } : {}),
  });
}

// A page reader returns one bounded window of its page and ends it with the
// offset of the next one. Cutting that window again at the general result cap
// hid most of the page and the continuation offset, so the model paged through
// it with guessed offsets (2026-11-10 latency audit L2). A tool that declares
// `windowedOutput` keeps the window it reports in `meta.windowChars`, as the
// iPhone loop already does for its page tools. The ceiling is the largest page
// window the search limits accept, plus the continuation and source lines.
export const WINDOWED_OUTPUT_CEILING = 100000 + 1024;
export function modelFacingCap(tool, result, maxOutputChars) {
  const window = tool?.windowedOutput === true ? Number(result?.meta?.windowChars) : NaN;
  return Number.isFinite(window) && window > maxOutputChars ? Math.min(Math.ceil(window), WINDOWED_OUTPUT_CEILING) : maxOutputChars;
}

const CONDENSED_MARKER = RESULT_CONTRACT.condense.marker;
export const IMAGE_NOT_ATTACHED_NOTE = '(screenshot not attached for the model on this protocol; read the page with fetch_url)';

function condenseOutput(outputJson, maxChars) {
  try {
    const parsed = JSON.parse(outputJson);
    const text = String(parsed.output ?? '');
    if (text.length <= maxChars) return outputJson;
    return JSON.stringify({ ...parsed, output: text.slice(0, maxChars) + '\n' + CONDENSED_MARKER });
  } catch {
    return outputJson.length > maxChars ? outputJson.slice(0, maxChars) + '\n' + CONDENSED_MARKER : outputJson;
  }
}

function resultMessageTokens(message) {
  const outputs = Array.isArray(message.functionCallOutputs) ? message.functionCallOutputs : Array.isArray(message.toolResults) ? message.toolResults : null;
  return estimateTextTokens(outputs ? outputs.map(item => String(item.output ?? '')).join('\n') : typeof message.content === 'string' ? message.content : '');
}

/**
 * Shrink older tool results inside the current turn's chain so a long tool
 * loop can keep going instead of failing with CONTEXT_BUDGET_EXCEEDED after
 * the tools already ran (2026-10-17 audit C-8). The newest `keepRecentResults`
 * result messages are left intact; call ids are never touched so the
 * Responses chain stays valid.
 *
 * `keepRecentTokens` keeps results by size instead of by count: the newest
 * result message always stays, and older ones stay while everything kept fits
 * the allowance. A member that read two sources can then still see both when
 * it writes its report, while a long run of full pages stays bounded
 * (2026-11-10 latency audit L2).
 */
export function compactToolChain(messages = [], { keepRecentResults = RESULT_CONTRACT.condense.keepRecentResults, keepRecentTokens = 0, maxOutputChars = RESULT_CONTRACT.condense.maxOutputChars } = {}) {
  const resultIndices = [];
  messages.forEach((message, index) => { if (message?.isToolResult) resultIndices.push(index); });
  // slice(-0) is the whole list: keeping none has to be said outright.
  const protect = new Set(keepRecentResults > 0 ? resultIndices.slice(-keepRecentResults) : []);
  if (keepRecentTokens > 0) {
    let kept = 0;
    for (const index of [...resultIndices].reverse()) {
      kept += resultMessageTokens(messages[index]);
      if (protect.size && kept > keepRecentTokens) break;
      protect.add(index);
    }
  }
  let changed = false;
  const next = messages.map((message, index) => {
    if (!message?.isToolResult || protect.has(index)) return message;
    // Older tool images (web_screenshot) lose their pixels first: they are
    // the largest items in the chain and the model already looked at them.
    if (message.toolImages && !message.toolImagesCondensed) { changed = true; return condenseToolImagesMessage(message); }
    if (Array.isArray(message.functionCallOutputs)) {
      const outputs = message.functionCallOutputs.map(item => ({ ...item, output: condenseOutput(String(item.output ?? ''), maxOutputChars) }));
      if (outputs.some((item, i) => item.output !== message.functionCallOutputs[i].output)) { changed = true; return { ...message, functionCallOutputs: outputs }; }
      return message;
    }
    if (Array.isArray(message.toolResults)) {
      // Anthropic / chat-completions IR results carry the same envelope JSON.
      const outputs = message.toolResults.map(item => ({ ...item, output: condenseOutput(String(item.output ?? ''), maxOutputChars) }));
      if (outputs.some((item, i) => item.output !== message.toolResults[i].output)) { changed = true; return { ...message, toolResults: outputs }; }
      return message;
    }
    const content = typeof message.content === 'string' ? message.content : '';
    if (content.length > maxOutputChars) { changed = true; return { ...message, content: content.slice(0, maxOutputChars) + '\n' + CONDENSED_MARKER }; }
    return message;
  });
  return { messages: next, changed };
}

const leftOut = new Set();
function reportLeftOut(id, problem) {
  if (leftOut.has(id) || leftOut.size > 200) return;
  leftOut.add(id);
  console.warn(`[tools] ${id} is not offered to the model: ${problem}`);
}

// One instance per loop. Aliases and call identities never leak between chats,
// roles or skills. Native protocol data lives only in this turn's transient
// messages (plus the bounded, protocol-neutral `toolChain` record the runner
// persists on the assistant message — see toolProtocol.js).
// `callIds`: the ids already used in this turn. A turn that rebuilds its session (loaded tool definitions,
// a supplement, a model switch, the round after routing closes) passes the same set to each one, so an id
// synthesized for a server that sends none can never repeat within the turn.
export function createFunctionCallingSession(config, tools = [], { callIds = new Set() } = {}) {
  const protocol = toolProtocolFor(config);
  const native = protocol !== 'xml';
  const strictArgs = protocol === 'responses';
  const byName = new Map();
  if (native) for (const tool of tools) {
    // A tool the model could never call is left out. It must not cost the user the answer to this message.
    const compiled = compileFunctionTool(tool);
    const problem = compiled.schemaError || (byName.has(compiled.definition.name) ? 'Another tool has the same function name.' : null);
    if (problem) { reportLeftOut(tool.id, problem); continue; }
    byName.set(compiled.definition.name, { tool, ...compiled });
  }
  const seenCallIds = callIds;
  const definitions = toolDefinitionsForProtocol([...byName.values()], protocol);
  // Tool ids are the names results carry on every protocol (the text protocol included).
  const toolsById = new Map(tools.map(tool => [tool.id, tool]));
  const capFor = (call, result, maxOutputChars) => modelFacingCap(toolsById.get(call?.name), result, maxOutputChars);
  /**
   * Images produced by a batch's tools (`result.meta.modelImage`, a data URL),
   * to be shown to the model: `[{ callId, name, text, dataUrl }]`. Bounded by
   * normalizeToolImages; empty on the XML protocol.
   */
  const imagesOf = (results = [], { labelFor } = {}) => {
    if (!native) return [];
    const images = [];
    for (const { call, result } of results) {
      const urls=Array.isArray(result?.meta?.modelImages)?result.meta.modelImages:[result?.meta?.modelImage];
      if (!urls.some(url=>typeof url==='string' && url.startsWith('data:image/'))) continue;
      const target = result?.meta?.finalUrl || result?.meta?.url || call.arguments?.url || '';
      const text = typeof labelFor === 'function' ? labelFor(call, result) : `[${call.name}${target ? ` of ${target}` : ''}]`;
      for (const dataUrl of urls.slice(0,4)) if (typeof dataUrl==='string' && dataUrl.startsWith('data:image/')) images.push({ callId: call.id, name: call.name, text, dataUrl, detail: result.meta.imageDetail });
    }
    return normalizeToolImages(images);
  };
  return {
    protocol,
    get native() { return protocol !== 'xml'; },
    definitions,
    /** Model-facing size limit of one result: the general cap, or the page window a reader declared. */
    outputCap(call, result, maxOutputChars = 8000) { return capFor(call, result, maxOutputChars); },
    requestOptions() {
      return native ? { functionTools: this.definitions, toolProtocol: protocol } : {};
    },
    parse(reply) {
      if (typeof reply === 'string') {
        // Legacy transports and injected offline fixtures still return strings.
        const parsed = parseModelResponse(reply);
        // On the text protocol the model writes the id itself, and often repeats one ("call_1" in every
        // response) or writes a number. The execution ledger needs every call of a turn to have its own
        // string id; a repeated or unusable one is replaced, the result still follows its call in order.
        for (const call of parsed.toolCalls) {
          if (typeof call.id !== 'string' || !call.id || call.id.length > 256 || seenCallIds.has(call.id)) {
            let n = seenCallIds.size + 1;
            do { call.id = `call_${n++}`; } while (seenCallIds.has(call.id));
          }
          seenCallIds.add(call.id);
        }
        return { text: reply, ...parsed };
      }
      if (!native) throw new Error('Invalid model tool response.');
      // T12: ids synthesized for id-less chat-completions calls stay unique
      // across the loop (seenCallIds rejects repeats).
      const synthesized = new Set();
      const synthesizeId = () => {
        let n = seenCallIds.size + synthesized.size + 1, id;
        do { id = `call_${n++}`; } while (seenCallIds.has(id) || synthesized.has(id));
        synthesized.add(id);
        return id;
      };
      const ir = parseAssistantResponse(reply, protocol, { synthesizeId });
      const calls = ir.toolCalls;
      if (calls.length > MAX_FUNCTION_CALLS_PER_RESPONSE) throw new Error('Model exceeded the per-response tool call limit. No calls in this batch were executed.');
      const ids = new Set();
      // Validate the entire batch before releasing any side effects.
      for (const item of calls) {
        if (typeof item.id !== 'string' || !item.id || item.id.length > 256 || ids.has(item.id) || seenCallIds.has(item.id)) {
          throw new Error('Missing or duplicate function call_id. No calls in this batch were executed.');
        }
        ids.add(item.id);
      }
      const toolCalls = calls.map(item => {
        const entry = byName.get(item.name);
        const parsed = entry?.parse(item.arguments, { strict: strictArgs });
        const error = !entry ? { error: 'UNKNOWN_TOOL', output: RESULT_CONTRACT.unknownToolOutput }
          : parsed.error ? parsed : null;
        return { id: item.id, name: entry?.tool.id || item.name, arguments: parsed?.args || {},
          ...(error ? { rejectedResult: { ok: false, error: error.error, output: error.output } } : {}) };
      });
      ids.forEach(id => seenCallIds.add(id));
      const text = modelReplyText(reply);
      // `protocolCalls` keeps the wire name / raw arguments the model produced so
      // the turn can be re-rendered for any protocol (persisted tool chain).
      const protocolCalls = calls.map(item => ({ id: item.id, name: item.name, arguments: item.arguments, raw: item.raw }));
      if (protocol === 'responses') return { text, thinking: text, toolCalls, responseItems: ir.responseItems, protocolCalls };
      return { text, thinking: text, toolCalls, protocol, protocolCalls };
    },
    append(messages, turn, results, { maxOutputChars = 8000 } = {}) {
      if (turn.responseItems) {
        return [...messages,
          { role: 'assistant', content: turn.text, responseItems: turn.responseItems },
          { role: 'user', content: '', isToolResult: true,
            functionCallOutputs: results.map(({ call, result }) => ({ type: 'function_call_output', call_id: call.id, output: toolOutput(result, capFor(call, result, maxOutputChars)) })) },
        ];
      }
      if (turn.protocol === 'anthropic' || turn.protocol === 'chat-completions') {
        const wireNames = new Map((turn.protocolCalls || []).map(call => [call.id, call.name]));
        return [...messages, ...toLoopMessages({
          text: turn.text,
          toolCalls: turn.protocolCalls || [],
          toolResults: results.map(({ call, result }) => ({ callId: call.id, name: wireNames.get(call.id) || call.name, output: toolOutput(result, capFor(call, result, maxOutputChars)) })),
        }, turn.protocol)];
      }
      // XML cannot carry the tool image (T10): say so in the text result so
      // the model does not believe it has seen the page.
      const textOnly = results.map(({ call, result }) => (typeof result?.meta?.modelImage === 'string' && typeof result.output === 'string'
        ? { call, result: { ...result, output: `${result.output}\n${IMAGE_NOT_ATTACHED_NOTE}` } } : { call, result }));
      return [...messages, { role: 'assistant', content: turn.text },
        { role: 'user', content: textOnly.map(({ call, result }) => formatToolResult(call, result, { maxOutputChars: capFor(call, result, maxOutputChars) })).join('\n\n'), isToolResult: true }];
    },
    imagesOf,
    /**
     * Append the image message for a batch after its results message. Returns
     * the messages unchanged when there is nothing to show (no images or XML),
     * so requests for image-free turns stay byte-identical.
     */
    appendToolImages(messages, images = []) {
      const message = toolImagesMessage(images, protocol);
      return message ? [...messages, message] : messages;
    },
    /**
     * Protocol-neutral IR of one executed tool turn, for the persisted
     * `toolChain` record. `argumentsFor(call)` lets the caller substitute
     * redacted arguments.
     */
    turnRecord(turn, results, { maxOutputChars = 8000, argumentsFor, images } = {}) {
      const wireCalls = new Map((turn.protocolCalls || []).map(call => [call.id, call]));
      const turnImages = normalizeToolImages(Array.isArray(images) ? images : imagesOf(results));
      return {
        // Transient: buildToolChainRecord drops `images` before persisting.
        ...(turnImages.length ? { images: turnImages } : {}),
        text: turn.text || '',
        toolCalls: (turn.toolCalls || []).map(call => {
          const wire = wireCalls.get(call.id);
          const args = typeof argumentsFor === 'function' ? argumentsFor(call) : call.arguments;
          return { id: call.id, name: wire?.name || call.name, arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}) };
        }),
        // The IR output is always the envelope JSON, whatever protocol ran the
        // turn; the XML renderer rebuilds <tool_result> from it.
        toolResults: results.map(({ call, result }) => ({ callId: call.id, name: wireCalls.get(call.id)?.name || call.name,
          output: toolOutput(result, maxOutputChars) })),
      };
    },
  };
}
