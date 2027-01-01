import { payloadAppearance } from '../shared/reasoningAppearance.js';
import { sendModelRequest } from '../runtime/providerDispatch.js';
import { emptyFailure, httpFailure, streamFailure } from './requestFailure.js';
// Messages API only: no Anthropic agent runtime, shell, or provider tool loop.
import { assertAnthropicCompletion, renderToolMessage, withAnthropicToolCache } from '../tools/toolProtocol.js';

function anthropicContent(content) {
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : []).map(part => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    if (part.type === 'image_url') {
      const url = part.image_url?.url || '';
      const match = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
      return { type: 'image', source: match ? { type: 'base64', media_type: match[1], data: match[2] } : { type: 'url', url } };
    }
    throw new Error('此 Anthropic 通道不支持该附件类型。');
  });
}

// Prompt caching (2026-10-17 audit C-5): the system prompt is now the
// cache-stable prefix (per-turn context rides in the latest user message), so
// one breakpoint at the end of the system block and one at the end of the
// history before the current turn let Anthropic reuse both across turns.
// Tool protocol (design audit E1): `tools` are `{name, description,
// input_schema}` (built by toolProtocol.js from the same compiled schemas),
// `tool_choice` defaults to auto, the last definition carries a third cache
// breakpoint (tools precede `system` in Anthropic's cache prefix order), and
// the loop's protocol-neutral toolCalls/toolResults messages are rendered as
// `tool_use` / `tool_result` blocks.
const CACHE_BREAKPOINT = { type: 'ephemeral' };
// Thinking counts as output. The usual allowance could end a request at a high level before its answer.
const OUTPUT_LIMIT = 8192, DEEP_OUTPUT_LIMIT = 32_000, DEEP_EFFORTS = new Set(['high', 'xhigh', 'max']);
export function anthropicRequestBody({ model, systemPrompt, messages, maxTokens, stream = false, promptCache = true, tools = null, toolChoice = null, reasoningEffort = null }) {
  const turns = messages.filter(m => ['user', 'assistant'].includes(m.role))
    .flatMap(m => renderToolMessage(m, 'anthropic') || [{ role: m.role, content: anthropicContent(m.content) }]);
  if (promptCache) {
    // Last assistant turn = end of the reusable history prefix.
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      if (turns[index].role !== 'assistant') continue;
      const content = turns[index].content;
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
      if (blocks.length) {
        blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: CACHE_BREAKPOINT };
        turns[index] = { role: 'assistant', content: blocks };
      }
      break;
    }
  }
  const system = systemPrompt
    ? (promptCache ? [{ type: 'text', text: systemPrompt, cache_control: CACHE_BREAKPOINT }] : systemPrompt)
    : '';
  const toolList = Array.isArray(tools) && tools.length ? (promptCache ? withAnthropicToolCache(tools, CACHE_BREAKPOINT) : tools) : null;
  const limit = DEEP_EFFORTS.has(reasoningEffort) ? DEEP_OUTPUT_LIMIT : OUTPUT_LIMIT;
  return { model, system, max_tokens: Math.max(1, Math.min(limit, Math.floor(maxTokens) || limit)), messages: turns, stream,
    ...(reasoningEffort ? { output_config: { effort: reasoningEffort } } : {}),
    ...(toolList ? { tools: toolList, tool_choice: toolChoice || { type: 'auto' } } : {}) };
}

// When `tools` is supplied the reply is `{ protocol:'anthropic', text, content, stopReason }`
// (text-only turns included) so the function-calling session can parse
// `tool_use` blocks; without tools the reply stays a plain string.
export async function requestAnthropicReply({ baseUrl, apiKey, model, systemPrompt, messages, signal, onDelta, onModelMetadata, onRequestAppearance, maxTokens, fetchImpl = fetch, promptCache = true, tools = null, toolChoice = null, reasoningEffort = null, attempt }) {
  const withTools = Array.isArray(tools);
  function validate(content, reason, metadata) {
    let responseStatus = 'incomplete';
    try {
      assertAnthropicCompletion(content, reason, withTools);
      responseStatus = 'completed';
    } finally {
      // A rejected tool batch can still have a real usage receipt.
      onModelMetadata?.({ ...metadata, finishReason: reason, responseStatus });
    }
  }
  const finish = (text, content, stopReason) => withTools ? { protocol: 'anthropic', text, content, stopReason } : text;
  const body = anthropicRequestBody({ model, systemPrompt, messages, maxTokens, stream: typeof onDelta === 'function', promptCache, tools: withTools ? tools : null, toolChoice, reasoningEffort });
  onRequestAppearance?.(body);
  const response = await sendModelRequest(fetchImpl, `${baseUrl.replace(/\/+$/, '')}/messages`, {
    method: 'POST', redirect: 'error', signal,
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
  }, body, attempt, 'anthropic-messages');
  if (!response.ok) {
    let body = null; try { body = await response.json(); } catch {}
    throw httpFailure(`Anthropic 请求失败（${response.status}）：${String(body?.error?.message || '').slice(0, 400)}`, response, body);
  }
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    const data = await response.json();
    if (data.error != null || data.content?.some?.(block => block?.error != null)) {
      onModelMetadata?.({responseStatus:'incomplete', usage:data.usage});
      throw new Error('模型返回的错误与结束状态冲突，未执行。');
    }
    const blocks = data.content;
    validate(blocks, data.stop_reason, { ...(payloadAppearance(data) ? { reasoningAppearance: payloadAppearance(data) } : {}),
      reportedModel: data.model, responseId: data.id, usage: data.usage, transport: 'anthropic-messages' });
    const text = blocks.filter(c => c.type === 'text').map(c => c.text).join('');
    const hasToolUse = withTools && blocks.some(c => c.type === 'tool_use');
    if (!text.trim() && !hasToolUse) throw emptyFailure('模型没有返回文字内容。');
    onModelMetadata?.({ ...(payloadAppearance(data) ? { reasoningAppearance: payloadAppearance(data) } : {}), reportedModel: data.model || '', responseId: data.id || '', usage:data.usage, transport: 'anthropic-messages' });
    if (onDelta && text) await onDelta({ delta: text, text });
    signal?.throwIfAborted();
    return finish(text, blocks, data.stop_reason);
  }
  let buffer = '', text = '', reason = '', stopped = false, count = 0;
  let usage = {}, receivedOutput = false;
  // Streaming tool_use blocks: `content_block_start` opens the block, the
  // `input_json_delta` events carry partial JSON, `content_block_stop` closes
  // it. Text blocks are kept too so the assembled `content` mirrors the
  // non-streaming reply.
  const openBlocks = new Map();
  const seenBlocks = new Set();
  const blocks = [];
  const decoder = new TextDecoder();
  const consume = async block => {
    signal?.throwIfAborted();
    const raw = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
    if (!raw) return;
    const event = JSON.parse(raw);
    const eventName = block.split(/\r?\n/).find(line => line.startsWith('event:'))?.slice(6).trim();
    if (event.type !== 'error' && (eventName === 'error' || event.error != null || event.message?.error != null ||
        event.content_block?.error != null || event.message?.content?.some?.(part => part?.error != null))) {
      onModelMetadata?.({responseStatus:'incomplete', usage:{...usage,...event.usage}});
      throw new Error('模型返回的错误与结束状态冲突，未执行。');
    }
    if (reason && (event.type === 'message_start' || event.type?.startsWith('content_block_'))) {
      throw new Error('模型结束后又返回内容，未执行。');
    }
    if (event.type === 'error') throw streamFailure(`模型流返回错误：${String(event.error?.message || '未知错误').slice(0, 400)}`, event);
    if (event.type === 'message_start') usage = {...(event.message?.usage || {})};
    if (event.type === 'message_delta' && event.usage) {
      usage = {...usage,...event.usage};
      receivedOutput ||= Number.isFinite(event.usage.output_tokens);
      // Each usage delta is cumulative. A lost message_stop must not settle
      // against message_start or turn the last observed count into a final bill.
      onModelMetadata?.({usage, usageIncomplete:true, responseStatus:'in_progress'});
    }
    if (event.type === 'message_start') onModelMetadata?.({ ...(payloadAppearance(event.message) ? { reasoningAppearance: payloadAppearance(event.message) } : {}), reportedModel: event.message?.model || '', responseId: event.message?.id || '', transport: 'anthropic-messages', usage, usageIncomplete:true, responseStatus: 'in_progress' });
    if (event.type === 'content_block_start') {
      if (!Number.isSafeInteger(event.index) || event.index < 0 || seenBlocks.has(event.index)) {
        throw new Error('模型内容块编号重复或无效，未执行。');
      }
      seenBlocks.add(event.index);
      const started = event.content_block || {};
      if (started.type === 'tool_use') {
        if (!withTools) throw new Error('模型返回了未请求的工具调用。');
        // The opening object either owns the input or leaves an empty
        // placeholder for deltas. Never overwrite a supplied argument set.
        const input = started.input;
        const canStream = input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length === 0;
        openBlocks.set(event.index, { type: 'tool_use', id: started.id, name: started.name, partialJson: canStream ? '' : null, input });
      } else if (started.type === 'text') {
        const initial = started.text || '';
        openBlocks.set(event.index, { type: 'text', text: initial });
        // Some compatible servers put the first visible text in the opening
        // block instead of sending an empty block followed by text_delta.
        if (typeof initial === 'string' && initial) {
          text += initial;
          await onDelta?.({ delta: initial, text });
        }
      } else {
        // Private thinking is not rendered or converted to a tool, but its
        // framing must still be complete when the message is sealed.
        openBlocks.set(event.index, { type: 'opaque' });
      }
    }
    if (event.type === 'content_block_delta') {
      const open = openBlocks.get(event.index);
      if (event.delta?.type === 'text_delta') {
        // Some compatible text-only streams omit the start event.
        if ((!open && seenBlocks.has(event.index)) || (open && open.type !== 'text')) {
          throw new Error('模型正文分片与内容块不一致。');
        }
        const delta = event.delta.text || '';
        text += delta;
        if (open) open.text += delta;
        await onDelta?.({ delta, text });
      } else if (event.delta?.type === 'input_json_delta') {
        if (open?.type !== 'tool_use' || open.partialJson === null || typeof event.delta.partial_json !== 'string') {
          throw new Error('模型工具参数分片无效，未执行。');
        }
        open.partialJson += event.delta.partial_json;
        if (open.partialJson.length > 256 * 1024) throw new Error('模型工具参数超过容量限制。');
      }
    }
    if (event.type === 'content_block_stop') {
      const open = openBlocks.get(event.index);
      if (!open) throw new Error('模型返回了未知的内容块结束事件。');
      openBlocks.delete(event.index);
      if (open.type === 'tool_use') {
        let input = open.input;
        if (open.partialJson?.trim()) {
          try { input = JSON.parse(open.partialJson); }
          catch { input = undefined; }
        }
        blocks.push({ type: 'tool_use', id: open.id, name: open.name, input });
      } else if (open.type === 'text') {
        blocks.push({ type: 'text', text: open.text });
      }
    }
    if (event.type === 'message_delta' && event.delta?.stop_reason != null) {
      if (reason || openBlocks.size || !event.delta.stop_reason) throw new Error('模型结束状态重复或仍有未完成的内容块。');
      reason = event.delta.stop_reason;
    }
    if (event.type === 'message_stop') {
      validate(blocks, reason, { usage, usageIncomplete: !receivedOutput });
      stopped = true;
    }
  };
  const reader = response.body.getReader();
  try {
    while (!stopped) {
      const { value, done } = await reader.read();
      if (done) break;
      count += value.length;
      if (count > 16 * 1024 * 1024) throw new Error('模型响应超过容量限制。');
      buffer += decoder.decode(value, { stream: true });
      let split;
      while ((split = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const separator = buffer.slice(split).match(/^\r?\n\r?\n/)[0];
        await consume(buffer.slice(0, split)); buffer = buffer.slice(split + separator.length);
        if (stopped) break;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim() && !stopped) await consume(buffer);
    signal?.throwIfAborted();
    if (!stopped) throw streamFailure('模型连接提前结束，未收到完整回复。');
    const hasToolUse = withTools && blocks.some(block => block.type === 'tool_use');
    if (!text.trim() && !hasToolUse) throw emptyFailure('模型没有返回文字内容。');
    onModelMetadata?.({usage});
    // Text blocks only streamed as deltas (no content_block_start) still count.
    const content = blocks.length ? blocks : (text ? [{ type: 'text', text }] : []);
    return finish(text, content, reason);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
