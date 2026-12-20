import { createInlineImageCollector } from './imageResults.js';
import { assertWireArguments } from '../tools/toolProtocol.js';
import { payloadAppearance } from '../shared/reasoningAppearance.js';
import { observeNativeItem } from '../tools/executionObservation.js';
import { requestEnvironment } from '../runtime/requestScope.js';
import { extractResponsesText, extractChatCompletionDelta, extractProviderErrorMessage } from './responseText.js';
import { createResponseItemCollector } from './responseItems.js';
import { createReasoningSummaryCollector } from './reasoningSummary.js';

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

function parseCodexSseEvent(block, strict) {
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
    if (strict) throw new Error('Malformed provider event in a tool response.');
    return null;
  }
}

function parseChatCompletionsSseEvent(block, strict) {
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
    if (strict) throw new Error('Malformed provider event in a tool response.');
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
  return new Error(
    `Model stopped producing output for ${Math.round(
      idleTimeoutMs / 1000,
    )} seconds. The request was cancelled because the stream stalled, not because the task was too long.`,
  );
}

// A completed text response need not wait for the transport to close.
// Only a protocol terminal can return this sentinel, never a partial frame.
const STREAM_END = Symbol('stream-end');

async function drainSseBuffer(buffer, onBlock, { includeTrailing = false, signal } = {}) {
  let remaining = buffer;

  while (true) {
    const separator = /\r?\n\r?\n/.exec(remaining);
    const separatorIndex = separator?.index ?? -1;
    if (separatorIndex === -1) {
      break;
    }

    const separatorLength = separator[0].length;
    const block = remaining.slice(0, separatorIndex);
    remaining = remaining.slice(separatorIndex + separatorLength);
    // A callback can cancel while further events (including a terminal)
    // are already buffered in the very same network packet.
    signal?.throwIfAborted();
    if (await onBlock(block) === STREAM_END) return STREAM_END;
  }

  if (includeTrailing && remaining.trim()) {
    signal?.throwIfAborted();
    await onBlock(remaining);
    remaining = '';
  }

  return remaining;
}

async function readSseStream(
  response,
  {
    missingBodyMessage,
    signal,
    idleTimeoutMs = resolveStreamIdleTimeoutMs(),
    processEventBlock,
  },
) {
  if (!response.body) {
    throw new Error(missingBodyMessage);
  }

  const reader = response.body.getReader();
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
      const { done, value } = await reader.read();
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
        buffer = await drainSseBuffer(buffer, processEventBlock, { signal });
        signal?.throwIfAborted();
        if (buffer === STREAM_END) return;
      } finally {
        handlingEvent = false;
        lastActivityAt = Date.now();
      }
    }

    buffer += decoder.decode();
    buffer = await drainSseBuffer(buffer, processEventBlock, { includeTrailing: true, signal });
  } catch (error) {
    if (stalled && !normalCompletion) {
      throw buildStreamStalledError(idleTimeoutMs);
    }
    throw error;
  } finally {
    clearInterval(stallChecker);
    await cleanupReader(reader);
    signal?.throwIfAborted();
  }
}

// Exported for tests: lets the unit test feed a mocked SSE stream directly
// without faking the full createCodexResponsesReply credential / fetch path.
export async function readCodexSseResponse(
  response,
  {
    onDelta,
    onReasoningDelta,
    onInlineImage,
    onInlineImagePreview,
    onNativeSearch,
    onExecutionEvent,
    onModelMetadata,
    returnToolResponse = false,
    idleTimeoutMs = resolveStreamIdleTimeoutMs(),
  } = {},
) {
  let deltaText = '';
  const summaries = createReasoningSummaryCollector();
  let completedResponse = null;
  const responseItems = returnToolResponse ? createResponseItemCollector() : null;
  const images = typeof onInlineImage === 'function' ? createInlineImageCollector() : null;
  // attemptedImageIds — dedup so we don't re-invoke onInlineImage for a
  // single image_generation_call that the stream surfaces twice (once
  // via response.output_item.done, again inside response.completed).
  // A failed callback still gets recorded here — same item, same crash,
  // no point retrying within one response.
  const attemptedImageIds = new Set();
  // injectedImageSnippets — the markdown URL strings we actually appended
  // into deltaText. The final-text branch uses this list to verify that
  // whichever text we end up returning (deltaText or canonical
  // completedText) carries every image we generated. Codex review round 2
  // (2026-04-29) caught two failure modes a Set-of-ids couldn't pin:
  //   • SET-only: completed-only path produced deltaText="<image markdown
  //     only>", emittedImageIds.size > 0 → returned deltaText, dropping
  //     the canonical text the model emitted in the response.completed
  //     payload.
  //   • SET-only: a save failure flipped emittedImageIds.size to 0 even
  //     though we'd already streamed the markdown to onDelta — but UI
  //     can't take it back.
  // Tracking the snippets themselves lets us implement the contract
  // verbatim: the returned text must contain (a) all canonical prose AND
  // (b) every image markdown we successfully injected.
  const injectedImageSnippets = [];
  const observedSearchIds = new Set();
  const observedItems = new Set();
  const observeItem = (item, status) => {
    const event = observeNativeItem(item, status);
    if (!event) return;
    const key = `${event.id}:${status}:${JSON.stringify(item.action || {})}`;
    if (observedItems.has(key)) return;
    observedItems.add(key);
    // A completed generation is only successful after its bytes are saved.
    if (item.type === 'image_generation_call' && status === 'completed') return;
    try { onExecutionEvent?.(event); } catch {}
  };
  const observeSearch = async item => {
    if (item?.type !== 'web_search_call' || item.status !== 'completed' || typeof onNativeSearch !== 'function') return;
    const id = item.id || 'completed-search';
    if (observedSearchIds.has(id)) return;
    observedSearchIds.add(id);
    try { await onNativeSearch(); } catch {}
  };

  // When an inline image lands, emit it as a markdown URL into the
  // streamed reply text. The snippet is appended to deltaText so the URL
  // survives the final return path AND streamed via onDelta so the
  // desktop UI can render it inline after the stream is confirmed.
  const emitInlineImage = async item => {
    if (typeof onInlineImage !== 'function') return;
    if (!item || typeof item !== 'object') return;
    const id = String(item.id || `${Date.now()}-${attemptedImageIds.size}`);
    if (attemptedImageIds.has(id)) return;
    attemptedImageIds.add(id);
    let snippet;
    try {
      snippet = await onInlineImage(item);
    } catch {
      // Save / sign failures must never break the chat reply — we just
      // skip the image. The model's prose still streams normally, and
      // injectedImageSnippets stays untouched so the final-text branch
      // does not append a markdown URL we never wrote.
      return;
    }
    if (typeof snippet !== 'string' || !snippet) return;
    injectedImageSnippets.push(snippet);
    deltaText += snippet;
    if (typeof onDelta === 'function') {
      await onDelta({ delta: snippet, text: deltaText });
    }
  };

  const processEventBlock = async block => {
    const event = parseCodexSseEvent(block, returnToolResponse || !!images);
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
    responseItems?.accept(event);
    images?.accept(event);
    if(event.type === 'response.image_generation_call.partial_image') await onInlineImagePreview?.(event);
    if (event.type === 'response.output_item.added') observeItem(event.item, 'running');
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
      completedResponse = event.response || completedResponse;
      const output = completedResponse?.output;
      if (Array.isArray(output)) {
        for (const item of output) {
          observeItem(item, item.status === 'failed' ? 'failed' : item.status === 'cancelled' ? 'cancelled' : item.status === 'incomplete' ? 'interrupted' : 'completed');
          await observeSearch(item);
        }
      }
      return;
    }

    if (
      event.type === CODEX_EVENT_TYPES.ERROR ||
      event.type === CODEX_EVENT_TYPES.FAILED
    ) {
      throw new Error(extractCodexEventError(event));
    }
  };

  await readSseStream(response, {
    missingBodyMessage: 'Codex OAuth request returned no response body.',
    idleTimeoutMs,
    processEventBlock,
  });

  const outputItems = responseItems?.complete();
  for (const item of images?.completed() || []) await emitInlineImage(item);
  const finish = text => returnToolResponse ? { protocol: 'responses', text, responseItems: outputItems } : text;

  // Final-text contract (Codex review round 2, 2026-04-29):
  //
  //   1. Canonical text — `extractResponsesText(completedResponse)` is
  //      authoritative when present; it's the model's own final
  //      answer assembled by the server from all output_text items.
  //      `deltaText` is just our running concatenation of streamed
  //      delta chunks plus any image markdown we appended.
  //
  //   2. Image markdown — every successfully injected snippet must
  //      appear in the returned text. Otherwise downstream
  //      `extractUrlAttachmentsFromText` won't see the .png URL and
  //      every generated image silently disappears from the assistant
  //      message.
  //
  // Failure modes we MUST NOT regress (each pinned by a test):
  //   • Pure text reply → return canonical completedText; no behaviour
  //     change vs pre-image-feature path.
  //   • Streamed text + image → completedText alone misses the image;
  //     deltaText already contains both, so return deltaText.
  //   • Completed-only payload (no text deltas) + image → completedText
  //     has the prose, deltaText has only the image markdown. Combine.
  //   • Save failure for one of N images → injectedImageSnippets only
  //     lists the ones that landed; we don't re-inject failed ones.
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
  const trimmedDelta = deltaText.trim();
  const baseText = completedText || trimmedDelta;

  if (!injectedImageSnippets.length) {
    if (baseText || outputItems?.some(item => item.type === 'function_call')) return finish(baseText);
    throw new Error('Codex OAuth request completed without returning a final reply.');
  }

  // Pick whichever base text already contains every image snippet —
  // that's the version that actually flowed through onDelta to the UI
  // in real time (so the user has already seen it inline). When neither
  // contains them all, append the missing snippets to the canonical
  // text so the final return matches the streamed UI state.
  const allInDelta = injectedImageSnippets.every(s => deltaText.includes(s));
  if (allInDelta && trimmedDelta) {
    // deltaText already has prose + images interleaved in the stream
    // order the user saw. Prefer it when completedText is absent OR
    // its prose is already a substring of deltaText.
    if (!completedText || deltaText.includes(completedText)) {
      return finish(trimmedDelta);
    }
    // completedText carries prose deltaText didn't catch (e.g. a chunk
    // arrived as part of the terminal payload, not as an output_text
    // delta). Append images to canonical text — see contract case 3.
  }

  if (completedText) {
    const missing = injectedImageSnippets.filter(s => !completedText.includes(s));
    if (!missing.length) return finish(completedText);
    // Snippets are wrapped with leading+trailing blank lines so a
    // simple concat keeps the markdown URL parseable by
    // extractUrlAttachmentsFromText without further glue.
    return finish([completedText, ...missing].join('').trimEnd());
  }

  if (trimmedDelta) return finish(trimmedDelta);
  throw new Error('Codex OAuth request completed without returning a final reply.');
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
  { onDelta, signal, enableTextStreamingOptimizations = false, onModelMetadata, idleTimeoutMs = resolveStreamIdleTimeoutMs(), returnToolResponse = false } = {},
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
      throw new Error(extractProviderErrorMessage(event, 'Streaming provider request failed.'));
    }
    const effort = payloadAppearance(event);
    if (effort) metadata.reasoningAppearance = effort;
    if (event.model) metadata = { ...metadata, reportedModel: event.model, responseId: event.id || '' };
    if (event.usage) metadata.usage = event.usage;
    const choice = event.choices?.[0];
    const finishReason = choice?.finish_reason;
    // Usage-only trailers can follow a terminal choice. Never append or
    // substitute tool arguments after the provider has closed that choice.
    if (returnToolResponse && completed && (finishReason || Object.keys(choice?.delta || {}).length)) {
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
    signal: enableTextStreamingOptimizations || returnToolResponse ? signal : undefined,
    missingBodyMessage: 'Streaming request returned no response body.',
    idleTimeoutMs,
    processEventBlock,
  });

  if (!completed) throw new Error('Provider stream ended before a completion event; the reply is incomplete.');
  if (returnToolResponse) {
    validateChatCompletion(metadata.finishReason, toolCallsByIndex.size > 0);
    const toolCalls = assembledToolCalls();
    assertWireArguments(toolCalls);
    const text = fullText.trim();
    if (!text && !toolCalls.length) throw new Error('Streaming request completed without returning a final reply.');
    onModelMetadata?.({ ...metadata, responseStatus: 'completed' });
    signal?.throwIfAborted();
    return { protocol: 'chat-completions', text, message: { role: 'assistant', content: fullText, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) } };
  }
  if (fullText.trim()) {
    onModelMetadata?.({ ...metadata, responseStatus: 'completed' });
    return fullText.trim();
  }

  throw new Error('Streaming request completed without returning a final reply.');
}
