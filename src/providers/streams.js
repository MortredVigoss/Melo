import { assertChatReceipts, assertWireArguments } from '../tools/toolProtocol.js';
import { payloadAppearance } from '../shared/reasoningAppearance.js';
import { observeNativeItem } from '../tools/executionObservation.js';
import { requestEnvironment } from '../runtime/requestScope.js';
import { extractResponsesText, extractChatCompletionDelta, extractProviderErrorMessage } from './responseText.js';
import { createResponseItemCollector } from './responseItems.js';
import { createReasoningSummaryCollector } from './reasoningSummary.js';
import { emptyFailure, stalledFailure, streamFailure } from './requestFailure.js';

const STREAM_END = Symbol('provider terminal');
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120000;

const CODEX_EVENT_TYPES = Object.freeze({
  OUTPUT_DELTA: 'response.output_text.delta',
  COMPLETED: 'response.completed',
  DONE: 'response.done',
  INCOMPLETE: 'response.incomplete',
  ERROR: 'error',
  FAILED: 'response.failed',
});

function resolveStreamIdleTimeoutMs() {
  const configured = Number.parseInt(requestEnvironment().MELO_STREAM_IDLE_TIMEOUT_MS || '', 10);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_STREAM_IDLE_TIMEOUT_MS;
}

function parseCodexSseEvent(block, strict = false) {
  const lines = block
    .split(/\r?\n/)
    .map(line => line.trimEnd());
  const dataLines = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) {
      continue;
    }

    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  if (!dataLines.length) {
    return null;
  }

  const payload = dataLines.join('\n').trim();
  if (!payload || payload === '[DONE]') {
    return null;
  }

  try {
    return JSON.parse(payload);
  } catch {
    if (strict) throw new Error('Malformed model stream event.');
    return null;
  }
}

function parseChatCompletionsSseEvent(block, strict = false) {
  const lines = block
    .split(/\r?\n/)
    .map(line => line.trimEnd());
  const dataLines = lines
    .filter(line => line && !line.startsWith(':'))
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trimStart());

  if (!dataLines.length) {
    return null;
  }

  const payload = dataLines.join('\n').trim();
  if (!payload || payload === '[DONE]') {
    return null;
  }

  try {
    return JSON.parse(payload);
  } catch {
    if (strict) throw new Error('Malformed model stream event.');
    return null;
  }
}

function extractCodexEventError(event) {
  if (!event || typeof event !== 'object') {
    return 'Codex OAuth request failed.';
  }

  if (event.type === 'error') {
    return (
      event.error?.message ||
      event.error?.code ||
      event.message ||
      event.code ||
      'Codex OAuth request failed.'
    );
  }

  if (event.type === 'response.failed') {
    return (
      event.error?.message ||
      event.error?.code ||
      event.response?.error?.message ||
      event.response?.error?.code ||
      event.response?.incomplete_details?.reason ||
      'Codex response failed.'
    );
  }

  return 'Codex OAuth request failed.';
}

async function cleanupReader(reader) {
  try {
    await reader.cancel();
  } catch {}

  try {
    reader.releaseLock();
  } catch {}
}

function buildStreamStalledError(idleTimeoutMs) {
  return stalledFailure(
    `Model stopped producing output for ${Math.round(
      idleTimeoutMs / 1000,
    )} seconds. The request was cancelled because the stream stalled, not because the task was too long.`,
  );
}

async function drainSseBuffer(buffer, onBlock, { includeTrailing = false } = {}) {
  let remaining = buffer;

  while (true) {
    const separatorIndex = remaining.search(/\r?\n\r?\n/);
    if (separatorIndex === -1) {
      break;
    }

    const separatorLength = remaining.startsWith('\r\n\r\n', separatorIndex) ? 4 : 2;
    const block = remaining.slice(0, separatorIndex);
    remaining = remaining.slice(separatorIndex + separatorLength);
    await onBlock(block);
  }

  if (includeTrailing && remaining.trim()) {
    await onBlock(remaining);
    remaining = '';
  }

  return remaining;
}

async function readSseStream(
  response,
  {
    missingBodyMessage,
    idleTimeoutMs = resolveStreamIdleTimeoutMs(),
    processEventBlock,
    signal,
  },
) {
  if (!response.body) {
    throw emptyFailure(missingBodyMessage);
  }

  const reader = response.body.getReader();
  let terminal = false;
  const consume = async block => {
    signal?.throwIfAborted();
    // Validate every complete event already received, including conflicting
    // receipts in this packet. A terminal never requires another socket read.
    if (await processEventBlock(block) === STREAM_END) terminal = true;
    signal?.throwIfAborted();
  };
  const decoder = new TextDecoder();
  let buffer = '';
  let lastActivityAt = Date.now();
  let stalled = false;
  let normalCompletion = false;
  // The idle clock measures the provider's silence. It stops while Melo's own
  // callback is handling an event, and starts again when that returns: a slow
  // consumer is not a stalled stream.
  let handlingEvent = false;
  const stallChecker = setInterval(() => {
    if (!handlingEvent && Date.now() - lastActivityAt > idleTimeoutMs) {
      stalled = true;
      void reader.cancel().catch(() => {});
      clearInterval(stallChecker);
    }
  }, Math.max(25, Math.min(5000, idleTimeoutMs)));
  stallChecker.unref?.();

  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) {
        // The watchdog stops a stalled stream with reader.cancel(), and a
        // cancelled read is FULFILLED with `done: true`; it never rejects.
        // Until 2026-11-14 this branch took that for a normal end, so the
        // stall was reported as "stream ended before completion", or, on a
        // request without tools, returned as a finished reply made of the
        // text received so far.
        if (stalled) throw buildStreamStalledError(idleTimeoutMs);
        clearInterval(stallChecker);
        normalCompletion = true;
        break;
      }

      lastActivityAt = Date.now();
      buffer += decoder.decode(value, { stream: true });
      handlingEvent = true;
      try {
        buffer = await drainSseBuffer(buffer, consume);
        if (terminal) break;
      } finally {
        handlingEvent = false;
        lastActivityAt = Date.now();
      }
    }

    buffer += decoder.decode();
    buffer = await drainSseBuffer(buffer, consume, { includeTrailing: true });
  } catch (error) {
    if (stalled && !normalCompletion) {
      throw buildStreamStalledError(idleTimeoutMs);
    }
    throw error;
  } finally {
    clearInterval(stallChecker);
    await cleanupReader(reader);
  }
}

// Exported for tests: lets the unit test feed a mocked SSE stream directly
// without faking the full createCodexResponsesReply credential / fetch path.
export async function readCodexSseResponse(
  response,
  {
    onDelta,
    onReasoningDelta,
    onNativeSearch,
    signal,
    onExecutionEvent,
    onModelMetadata,
    enableTextStreamingOptimizations = false,
    returnToolResponse = false,
    idleTimeoutMs = resolveStreamIdleTimeoutMs(),
  } = {},
) {
  let deltaText = '';
  const summaries = createReasoningSummaryCollector();
  let completedResponse = null;
  const responseItems = createResponseItemCollector({ requireCompletion: returnToolResponse || enableTextStreamingOptimizations });
  const observedSearchIds = new Set();
  const observedItems = new Set();
  const observeItem = (item, status) => {
    const event = observeNativeItem(item, status);
    if (!event) return;
    const key = `${event.id}:${status}:${JSON.stringify(item.action || {})}`;
    if (observedItems.has(key)) return;
    observedItems.add(key);
    try { onExecutionEvent?.(event); } catch {}
  };
  const observeSearch = async item => {
    if (item?.type !== 'web_search_call' || item.status !== 'completed' || typeof onNativeSearch !== 'function') return;
    const id = item.id || 'completed-search';
    if (observedSearchIds.has(id)) return;
    observedSearchIds.add(id);
    try { await onNativeSearch(); } catch {}
  };

  const processEventBlock = async block => {
    const event = parseCodexSseEvent(block, returnToolResponse);
    if (!event) {
      return;
    }
    const summary = summaries.accept(event);
    if (summary) await onReasoningDelta?.(summary);
    if (event.response) onModelMetadata?.({
      ...(payloadAppearance(event.response) ? { reasoningAppearance: payloadAppearance(event.response) } : {}),
      reportedModel: event.response.model, responseId: event.response.id, usage: event.response.usage,
      responseStatus: event.response.status || ({ 'response.completed': 'completed', 'response.done': 'completed', 'response.incomplete': 'incomplete', 'response.failed': 'failed' })[event.type],
      finishReason: event.response.incomplete_details?.reason || event.response.error?.code,
    });
    if (enableTextStreamingOptimizations && [CODEX_EVENT_TYPES.COMPLETED, CODEX_EVENT_TYPES.DONE, CODEX_EVENT_TYPES.INCOMPLETE].includes(event.type) &&
        (!event.response || Array.isArray(event.response) || typeof event.response !== 'object')) {
      throw streamFailure('Responses stream incomplete: malformed completion receipt.');
    }
    responseItems.accept(event);
    if (event.type === 'response.output_item.added') {
      observeItem(event.item, 'running');
      // What the model said on the way makes room for its answer (answerMessages).
      if (event.item?.type === 'message' && event.item.phase === 'final_answer') deltaText = '';
    }
    if (event.type === 'response.output_item.done') {
      observeItem(event.item, event.item?.status === 'failed' ? 'failed' : event.item?.status === 'cancelled' ? 'cancelled' : event.item?.status === 'incomplete' ? 'interrupted' : 'completed');
      await observeSearch(event.item);
    }

    if (
      event.type === CODEX_EVENT_TYPES.OUTPUT_DELTA &&
      typeof event.delta === 'string'
    ) {
      deltaText += event.delta;
      if (typeof onDelta === 'function') {
        await onDelta({
          delta: event.delta,
          text: deltaText,
        });
      }
      return;
    }

    if (
      event.type === CODEX_EVENT_TYPES.COMPLETED ||
      event.type === CODEX_EVENT_TYPES.DONE ||
      event.type === CODEX_EVENT_TYPES.INCOMPLETE
    ) {
      completedResponse = responseItems.closing(event.response) || completedResponse;
      // Under heavy load an item can arrive only inside the terminal payload.
      const output = completedResponse?.output;
      if (Array.isArray(output)) {
        for (const item of output) {
          observeItem(item, item.status === 'failed' ? 'failed' : item.status === 'cancelled' ? 'cancelled' : item.status === 'incomplete' ? 'interrupted' : 'completed');
          await observeSearch(item);
        }
      }
      if (enableTextStreamingOptimizations) return STREAM_END;
      return;
    }

    if (
      event.type === CODEX_EVENT_TYPES.ERROR ||
      event.type === CODEX_EVENT_TYPES.FAILED
    ) {
      throw streamFailure(extractCodexEventError(event), event);
    }
  };

  await readSseStream(response, {
    signal,
    missingBodyMessage: 'Codex OAuth request returned no response body.',
    idleTimeoutMs,
    processEventBlock,
  });

  if (enableTextStreamingOptimizations && !completedResponse) throw streamFailure('Responses stream ended before completion.');
  const outputItems = returnToolResponse ? responseItems.complete() : null;
  const finish = text => returnToolResponse ? { protocol: 'responses', text, responseItems: outputItems } : text;

  // The text the server assembled from all output items is authoritative; the
  // running concatenation of the streamed chunks stands in when it is missing.
  let completedText = extractResponsesText(completedResponse);
  const annotations = (completedResponse?.output || []).flatMap(item => item.type === 'message' ? (item.content || []).flatMap(c => c.annotations || []) : [])
    .filter(a => a.type === 'url_citation' && /^https?:\/\//.test(a.url || ''));
  const links = [...new Map(annotations.map(a => [a.url, a])).values()];
  if (links.length) {
    try { onExecutionEvent?.({ kind: 'sources', sources: links.map(a => ({ url: a.url, title: a.title, reading: 'unknown' })) }); } catch {}
    const missing = links.filter(a => !completedText.includes(a.url));
    if (missing.length) completedText += '\n\n' + missing.map(a => `[source: ${a.url}]`).join(' ');
  }
  onModelMetadata?.({ reportedModel: completedResponse?.model || '', responseId: completedResponse?.id || '', usage: completedResponse?.usage, responseStatus: completedResponse?.status || (completedResponse ? 'completed' : 'interrupted'), finishReason: completedResponse?.incomplete_details?.reason });
  const text = completedText || deltaText.trim();
  if (text || outputItems?.some(item => item.type === 'function_call')) return finish(text);
  const silent = 'Codex OAuth request completed without returning a final reply.';
  // Cut off by a limit of the service, it would end the same way again.
  throw completedResponse?.status === 'incomplete' ? new Error(silent) : emptyFailure(silent);
}

// A transport ending (EOF or [DONE]) is not a decision to invoke tools.
// Use the same receipt contract for complete JSON and assembled SSE replies.
export function validateChatCompletion(finishReason, hasCalls) {
  if (hasCalls ? finishReason === 'tool_calls' : !finishReason || finishReason === 'stop') return;
  throw new Error(`Provider response incomplete (finish_reason: ${String(finishReason ?? 'missing').slice(0, 60)}).`);
}

// Tool protocol (design audit E1): with `returnToolResponse` the streamed
// `delta.tool_calls` fragments are accumulated by `index` (id / function.name
// arrive on the first fragment, `function.arguments` is concatenated) and the
// reply is `{ protocol:'chat-completions', text, message:{ role, content,
// tool_calls? } }`; `finish_reason:'tool_calls'` then counts as completion.
export async function readChatCompletionsSseResponse(
  response,
  { onDelta, signal, onModelMetadata, idleTimeoutMs = resolveStreamIdleTimeoutMs(), returnToolResponse = false, enableTextStreamingOptimizations = false } = {},
) {
  let fullText = '';
  let metadata = {};
  let completed = false;
  const toolCallsByIndex = new Map();
  const accumulateToolCalls = event => {
    const fragments = event.choices?.[0]?.delta?.tool_calls;
    if (fragments == null) return;
    if (!Array.isArray(fragments)) throw new Error('Malformed tool fragments.');
    for (const fragment of fragments) {
      if (!fragment || typeof fragment !== 'object' || (fragment.type && fragment.type !== 'function'))
        throw new Error('Invalid streamed tool call.');
      if (fragment.index != null && (!Number.isSafeInteger(fragment.index) || fragment.index < 0) ||
          (fragment.function?.arguments != null && typeof fragment.function.arguments !== 'string'))
        throw new Error('Malformed tool fragment.');
      const index = fragment.index ?? toolCallsByIndex.size;
      const current = toolCallsByIndex.get(index) || { id: '', type: 'function', function: { name: '', arguments: '' } };
      if ((current.id && fragment.id && current.id !== fragment.id) ||
          (current.function.name && fragment.function?.name && current.function.name !== fragment.function.name))
        throw new Error('Conflicting streamed tool identity.');
      if (typeof fragment.id === 'string' && fragment.id) current.id = fragment.id;
      if (typeof fragment.type === 'string' && fragment.type) current.type = fragment.type;
      if (typeof fragment.function?.name === 'string' && fragment.function.name) current.function.name = fragment.function.name;
      if (typeof fragment.function?.arguments === 'string') current.function.arguments += fragment.function.arguments;
      if (current.function.arguments.length > 256 * 1024) throw new Error('Streamed tool arguments exceed the size limit.');
      toolCallsByIndex.set(index, current);
    }
  };
  const assembledToolCalls = () => [...toolCallsByIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call);

  const processEventBlock = async block => {
    if (block.split(/\r?\n/).some(line => /^data:\s*\[DONE\]\s*$/.test(line))) {
      completed = true;
      // A finish_reason may be followed by a separate usage event. Wait for
      // [DONE] (or the existing EOF path), not just the final choice.
      if (enableTextStreamingOptimizations) return STREAM_END;
      return;
    }
    const event = parseChatCompletionsSseEvent(block, returnToolResponse);
    if (!event) {
      return;
    }

    if (event?.error) {
      throw streamFailure(extractProviderErrorMessage(event, 'Streaming provider request failed.'), event);
    }
    assertChatReceipts(event, true);
    const effort = payloadAppearance(event);
    if (effort) metadata.reasoningAppearance = effort;
    if (event.model) metadata = { ...metadata, reportedModel: event.model, responseId: event.id || '' };
    if (event.usage) metadata.usage = event.usage;
    const choice = event.choices?.[0];
    const finishReason = choice?.finish_reason;
    // Usage-only trailers can follow a terminal choice. Never append or
    // substitute tool arguments after the provider has closed that choice.
    if ((returnToolResponse || enableTextStreamingOptimizations) && completed && (finishReason || Object.keys(choice?.delta || {}).length)) {
      throw new Error('Provider response incomplete (data after terminal choice).');
    }
    if (returnToolResponse) accumulateToolCalls(event);
    if (finishReason) {
      metadata.finishReason = finishReason;
      try {
        validateChatCompletion(finishReason, toolCallsByIndex.size > 0);
      } catch (error) {
        onModelMetadata?.({ ...metadata, responseStatus:'incomplete' });
        throw error;
      }
      completed = true;
    }
    if (effort || event.model || event.usage || finishReason) onModelMetadata?.({ ...metadata, responseStatus: completed ? 'completed' : 'in_progress' });

    const delta = extractChatCompletionDelta(event);
    if (delta) {
      fullText += delta;
      if (typeof onDelta === 'function') {
        await onDelta({
          delta,
          text: fullText,
        });
      }
    }
  };

  await readSseStream(response, {
    signal,
    missingBodyMessage: 'Streaming request returned no response body.',
    idleTimeoutMs,
    processEventBlock,
  });

  if (!completed) throw streamFailure('Provider stream ended before a completion event; the reply is incomplete.');
  if (returnToolResponse) {
    validateChatCompletion(metadata.finishReason, toolCallsByIndex.size > 0);
    const toolCalls = assembledToolCalls();
    assertWireArguments(toolCalls);
    const text = fullText.trim();
    if (!text && !toolCalls.length) throw emptyFailure('Streaming request completed without returning a final reply.');
    onModelMetadata?.({ ...metadata, responseStatus: 'completed' });
    signal?.throwIfAborted();
    return { protocol: 'chat-completions', text, message: { role: 'assistant', content: fullText, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) } };
  }
  if (fullText.trim()) {
    onModelMetadata?.({ ...metadata, responseStatus: 'completed' });
    return fullText.trim();
  }

  throw emptyFailure('Streaming request completed without returning a final reply.');
}
