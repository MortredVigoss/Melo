import { beginUsage } from './runtime/usageLedger.js';
import { payloadAppearance, reasoningAppearance } from './shared/reasoningAppearance.js';
import { bindProviderOwner, sendModelRequest } from './runtime/providerDispatch.js';
import { withModelRetry } from './runtime/modelRetry.js';
import { emptyFailure, httpFailure } from './providers/requestFailure.js';
import { traceModelCall, traceEvent } from './runtime/loopTrace.js';
import { connectionForModel, resolvedModelCapabilities, normalizeModelCapabilities } from '../shared/agent/modelCapabilities.js';
import { normalizeUsage } from './runtime/usage.js';
import { modelReplyText } from './tools/functionCalling.js';
import { isToolProtocolMessage, renderToolMessage } from './tools/toolProtocol.js';
import { prepareVisionInputs } from './media/visionInputs.js';
import { fastGenerationOptions } from './shared/fastGeneration.js';
import { requestAnthropicReply } from './providers/anthropic.js';
import { DEFAULT_MODEL_CATALOGS, codexReasoningEffort, normalizeReasoningEffort } from './shared/modelCatalog.js';
import { reasoningLevels } from './shared/reasoningLevel.js';
import { readCodexModelCatalog } from './providers/codexModels.js';
import { assertChatReceipts, assertWireArguments } from './tools/toolProtocol.js';
import { readCodexSseResponse, readChatCompletionsSseResponse, validateChatCompletion } from './providers/streams.js';
export { readCodexSseResponse } from './providers/streams.js';
import { normalizeMessageContent, extractAssistantText, extractProviderErrorMessage } from './providers/responseText.js';
import { requestEnvironment } from './runtime/requestScope.js';
import { arch, platform, release } from 'node:os';
import { createCapabilityRecorder } from './runtime/capabilities.js';
import { resolveRuntimePaths } from './runtime/paths.js';
import { buildPromptCacheKey } from './retrieval/promptCacheKey.js';
import { getCodexCredential } from './codexAuth.js';

const DEFAULT_CODEX_REQUEST_TIMEOUT_MS = 600000;
const DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS = 600000;
const DEFAULT_CODEX_FAST_REASONING_EFFORT = 'low';
const DEFAULT_CODEX_TEXT_VERBOSITY = 'medium';
const DEFAULT_CODEX_BASE_URL = 'https://chatgpt.com/backend-api';

const DEFAULT_DISCOVERED_MODELS = DEFAULT_MODEL_CATALOGS;
const CODEX_NATIVE_WEB_SEARCH_TOOL = Object.freeze({
  type: 'web_search',
  external_web_access: true,
});

/** Whether a user message carries a picture. Tool pictures (web_screenshot) are not the user's. */
export function messagesHaveInputImages(messages) {
  return Array.isArray(messages) && messages.some(message => message?.role === 'user' && !message.isToolResult &&
    Array.isArray(message.content) && message.content.some(part => part?.type === 'image_url' && String(part.image_url?.url || '').trim()));
}

let keepAliveSetupPromise = null;

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '');
}

function withTimeoutSignal(timeoutMs, signal) {
  if (!signal) {
    return AbortSignal.timeout(timeoutMs);
  }

  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

async function ensureFetchKeepAliveConfigured() {
  if (keepAliveSetupPromise) {
    return keepAliveSetupPromise;
  }

  keepAliveSetupPromise = (async () => {
    try {
      const { Agent, setGlobalDispatcher } = await import('undici');
      setGlobalDispatcher(
        new Agent({
          keepAliveTimeout: 30_000,
          keepAliveMaxTimeout: 300_000,
          connections: 32,
        }),
      );
      return true;
    } catch {
      return false;
    }
  })();

  return keepAliveSetupPromise;
}

function isAbortError(error) {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (error.name === 'AbortError' || error.code === 'ABORT_ERR'),
  );
}

function uniqueModels(models = [], currentModel = '') {
  return Array.from(
    new Set(
      [currentModel, ...(Array.isArray(models) ? models : [])]
        .map(value => String(value || '').trim())
        .filter(Boolean),
    ),
  );
}

function resolveFastCodexReasoningEffort(model, fallback) {
  return normalizeReasoningEffort(model, requestEnvironment().MELO_CODEX_FAST_REASONING_EFFORT || fallback, fallback);
}

function resolveCodexRequestTimeoutMs() {
  const configured = Number.parseInt(
    requestEnvironment().MELO_CODEX_REQUEST_TIMEOUT_MS ||
      requestEnvironment().MELO_CODEX_TIMEOUT_MS ||
      '',
    10,
  );

  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_CODEX_REQUEST_TIMEOUT_MS;
}

function createCodexSessionId() {
  return globalThis.crypto.randomUUID();
}

function resolveCodexResponsesEndpoint(baseUrl) {
  const normalized = normalizeBaseUrl(baseUrl || DEFAULT_CODEX_BASE_URL);

  if (normalized.endsWith('/codex/responses')) {
    return normalized;
  }

  if (normalized.endsWith('/codex')) {
    return `${normalized}/responses`;
  }

  return `${normalized}/codex/responses`;
}

function buildCodexResponsesHeaders({ accessToken, accountId, sessionId }) {
  return {
    authorization: `Bearer ${accessToken}`,
    'chatgpt-account-id': accountId,
    originator: 'pi',
    'user-agent': `pi (${platform()} ${release()}; ${arch()})`,
    'openai-beta': 'responses=experimental',
    accept: 'text/event-stream',
    'content-type': 'application/json',
    session_id: sessionId,
  };
}

function normalizeProviderMessageContent(content) {
  if (typeof content === 'string') {
    return content.trim();
  }

  if (!Array.isArray(content)) {
    return '';
  }

  const parts = [];
  for (const item of content) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) {
        parts.push({ type: 'text', text });
      }
      continue;
    }

    if (item?.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      parts.push({ type: 'text', text: item.text.trim() });
      continue;
    }

    if (
      item?.type === 'image_url' &&
      typeof item?.image_url?.url === 'string' &&
      item.image_url.url.trim()
    ) {
      parts.push({
        type: 'image_url',
        image_url: {
          url: item.image_url.url.trim(),
          ...(item.image_url.detail ? { detail: item.image_url.detail } : {}),
        },
      });
      continue;
    }

    // Preserve audio_attachment parts so resolveAudioAttachments can convert them
    // to input_audio (base64) asynchronously after normalization.
    if (item?.type === 'audio_attachment' && item.audio_attachment?.url) {
      parts.push(item);
    }
  }

  if (!parts.length) {
    return '';
  }

  return parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts;
}

function normalizeProviderMessages(messages = []) {
  return messages
    .map(message => isToolProtocolMessage(message)
      // Protocol-neutral tool turns (design audit E1) are rendered by the
      // transport (anthropic.js / chat-completions below), not flattened here.
      ? message
      : {
        role: message?.role,
        content: normalizeProviderMessageContent(message?.content),
      })
    .filter(message => {
      if (isToolProtocolMessage(message)) return true;
      if (message.role !== 'user' && message.role !== 'assistant') {
        return false;
      }
      return Boolean(normalizeMessageContent(message.content));
    });
}

function normalizeAttachmentUrl(url = '') {
  return String(url || '').trim();
}

function extractDataUrlMetadata(url = '') {
  const normalizedUrl = normalizeAttachmentUrl(url);
  const match = normalizedUrl.match(/^data:([^;,]+)?(?:;[^,]*)?,/i);
  return {
    mimeType: match?.[1]?.toLowerCase() || '',
    isDataUrl: normalizedUrl.startsWith('data:'),
  };
}

async function readAttachmentResource(url, { timeoutMs = 30000, signal } = {}) {
  const normalizedUrl = normalizeAttachmentUrl(url);
  if (!normalizedUrl) {
    return null;
  }

  if (normalizedUrl.startsWith('data:')) {
    const base64 = normalizedUrl.split(',')[1] || '';
    if (!base64) {
      return null;
    }
    return {
      buffer: Buffer.from(base64, 'base64'),
      contentType: extractDataUrlMetadata(normalizedUrl).mimeType,
    };
  }

  const response = await fetch(normalizedUrl, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    return null;
  }

  return {
    buffer: Buffer.from(await response.arrayBuffer()),
    contentType: String(response.headers.get('content-type') || '').toLowerCase(),
  };
}

async function readAttachmentBuffer(url, { timeoutMs = 30000 } = {}) {
  const resource = await readAttachmentResource(url, { timeoutMs });
  return resource?.buffer || null;
}

function inferAttachmentExtension({ mimeType = '', fileName = '', url = '' } = {}, fallback = 'bin') {
  const normalizedMime = String(mimeType || '').toLowerCase();
  if (normalizedMime.includes('wav')) return 'wav';
  if (normalizedMime.includes('mpeg') || normalizedMime.includes('mp3')) return 'mp3';
  if (normalizedMime.includes('ogg') || normalizedMime.includes('opus')) return 'ogg';
  if (normalizedMime.includes('webm')) return 'webm';
  if (normalizedMime.includes('mp4')) return 'mp4';
  if (normalizedMime.includes('quicktime')) return 'mov';

  const candidate = String(fileName || url || '');
  const match = candidate.match(/\.([a-z0-9]+)(?:$|[?#])/i);
  return match ? match[1].toLowerCase() : fallback;
}

// Resolve the audio format string ('wav', 'mp3', 'ogg', etc.) from an attachment descriptor.
function inferAudioFormat(attachment = {}) {
  const mime = String(attachment?.mimeType || '').toLowerCase();
  if (mime.includes('wav') || mime.includes('wave')) return 'wav';
  if (mime.includes('mp3') || mime.includes('mpeg')) return 'mp3';
  if (mime.includes('ogg') || mime.includes('vorbis') || mime.includes('opus')) return 'ogg';
  if (mime.includes('flac')) return 'flac';
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('m4a') || mime.includes('aac') || mime.includes('mp4')) return 'mp4';
  const ext = inferAttachmentExtension(attachment, '');
  if (['wav', 'mp3', 'ogg', 'flac', 'webm', 'm4a', 'mp4'].includes(ext)) return ext;
  return 'wav';
}

// Converts all audio_attachment content parts to input_audio (base64 PCM/encoded)
// so the LLM can process the audio natively when the model supports it.
// For data: URLs the base64 is extracted directly; for https: URLs the file is fetched.
async function resolveAudioAttachments(messages = [], { signal } = {}) {
  const results = [];
  for (const message of messages) {
    if (message?.role !== 'user' || !Array.isArray(message.content)) {
      results.push(message);
      continue;
    }

    const newContent = [];
    for (const part of message.content) {
      if (part?.type !== 'audio_attachment') {
        newContent.push(part);
        continue;
      }

      const url = String(part.audio_attachment?.url || '');
      if (!url) {
        continue;
      }

      let audioPart = null;

      if (/^data:audio\//i.test(url)) {
        // data: URL — extract base64 without a fetch
        const commaIdx = url.indexOf(',');
        if (commaIdx > 0) {
          const header = url.slice(0, commaIdx);
          const base64 = url.slice(commaIdx + 1);
          const fmtMatch = header.match(/data:audio\/([a-zA-Z0-9]+)/i);
          const format = fmtMatch ? fmtMatch[1].toLowerCase() : 'wav';
          audioPart = { type: 'input_audio', input_audio: { data: base64, format } };
        }
      } else if (/^https?:\/\//i.test(url)) {
        // Remote URL — fetch and base64-encode
        try {
          const buffer = await readAttachmentBuffer(url, { timeoutMs: 30000, signal });
          if (buffer && buffer.length) {
            const format = inferAudioFormat(part.audio_attachment);
            audioPart = { type: 'input_audio', input_audio: { data: buffer.toString('base64'), format } };
          }
        } catch {
          // skip if fetch fails
        }
      }

      if (audioPart) {
        newContent.push(audioPart);
      }
    }

    // Collapse back to a plain string if only one text part remains
    const normalized =
      newContent.length === 1 && newContent[0]?.type === 'text'
        ? newContent[0].text
        : newContent;
    results.push({ ...message, content: normalized });
  }
  return results;
}

function inferImageMimeType(attachment = {}, contentType = '') {
  const normalizedContentType = String(contentType || '').toLowerCase();
  if (normalizedContentType.startsWith('image/')) {
    return normalizedContentType.split(';', 1)[0];
  }

  const normalizedMimeType = String(attachment?.mimeType || '').toLowerCase();
  if (normalizedMimeType.startsWith('image/')) {
    return normalizedMimeType.split(';', 1)[0];
  }

  const dataUrlMimeType = extractDataUrlMetadata(attachment?.url).mimeType;
  if (dataUrlMimeType.startsWith('image/')) {
    return dataUrlMimeType;
  }

  const extension = inferAttachmentExtension(attachment, '');
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg';
  if (extension === 'png') return 'image/png';
  if (extension === 'gif') return 'image/gif';
  if (extension === 'webp') return 'image/webp';
  if (extension === 'bmp') return 'image/bmp';
  if (extension === 'svg') return 'image/svg+xml';
  if (extension === 'avif') return 'image/avif';
  return 'image/png';
}

async function buildCodexImageInputPart(item = {}) {
  const imageUrl = normalizeAttachmentUrl(item?.image_url?.url);
  if (!imageUrl) {
    return null;
  }

  if (imageUrl.startsWith('data:image/')) {
    return {
      type: 'input_image',
      ...(item.image_url?.detail ? { detail: item.image_url.detail } : {}),
      image_url: imageUrl,
    };
  }

  const resource = await readAttachmentResource(imageUrl, { timeoutMs: 30000 });
  if (!resource?.buffer?.length) {
    return {
      type: 'input_image',
      ...(item.image_url?.detail ? { detail: item.image_url.detail } : {}),
      image_url: imageUrl,
    };
  }

  const mimeType = inferImageMimeType({ url: imageUrl }, resource.contentType);
  return {
    type: 'input_image',
      ...(item.image_url?.detail ? { detail: item.image_url.detail } : {}),
    image_url: `data:${mimeType};base64,${resource.buffer.toString('base64')}`,
  };
}

async function buildCodexUserContentParts(content, { signal } = {}) {
  const sourceParts = Array.isArray(content)
    ? content
    : typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : [];
  const parts = [];

  for (const item of sourceParts) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) {
        parts.push({ type: 'input_text', text });
      }
      continue;
    }

    if (item?.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      parts.push({ type: 'input_text', text: item.text.trim() });
      continue;
    }

    if (
      item?.type === 'image_url' &&
      typeof item?.image_url?.url === 'string' &&
      item.image_url.url.trim()
    ) {
      const imagePart = await buildCodexImageInputPart(item);
      if (imagePart) {
        parts.push(imagePart);
      }
      continue;
    }

    if (item?.type === 'audio_attachment') {
      // The Codex/ChatGPT responses endpoint rejects input_audio content parts.
      // Transcript context is already injected as a separate text part upstream
      // (see resolveAudioAttachments / transcript-injection in the bot and chat
      // pipelines), so we silently drop the raw audio part here instead of
      // emitting a redundant "[Audio attachment: …]" placeholder that would
      // confuse the model.
      continue;
    }

    if (item?.type === 'video_attachment') {
      continue;
    }
  }

  return parts;
}

function buildCodexAssistantContentParts(content) {
  const text = normalizeMessageContent(content);
  if (!text) {
    return [];
  }

  return [
    {
      type: 'output_text',
      text,
      annotations: [],
    },
  ];
}

export async function buildCodexResponsesInput(messages = [], { signal } = {}) {
  const results = [];

  for (const message of messages) {
    if (Array.isArray(message?.responseItems)) {
      results.push(...message.responseItems);
      continue;
    }
    if (Array.isArray(message?.functionCallOutputs)) {
      results.push(...message.functionCallOutputs);
      continue;
    }
    if (message?.role !== 'user' && message?.role !== 'assistant') {
      continue;
    }

    if (message.role === 'assistant') {
      const content = buildCodexAssistantContentParts(message.content);
      if (!content.length) {
        continue;
      }

      results.push({
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content,
      });
      continue;
    }

    const content = await buildCodexUserContentParts(message.content, { signal });
    if (!content.length) {
      continue;
    }

    results.push({
      role: 'user',
      content,
    });
  }

  return results;
}

async function codexHttpFailure(response) {
  const raw = (await response.text()).trim(), status = `(${response.status} ${response.statusText})`;
  let payload = null;
  try { payload = JSON.parse(raw); } catch {}
  const message = payload?.error?.message || payload?.message || payload?.detail || raw;
  return httpFailure(`Codex OAuth request failed ${status}${raw ? `: ${message}` : '.'}`, response, payload);
}

// Exported for tests so payload-level regressions (Codex review 2026-04-30:
// `tools` / `instructions` / `model` combinations across edit-mode,
// pure-generate and pure-text cases) can be pinned without standing up
// the real credential file or the real /codex/responses endpoint. The
// `_credentialProvider` and `_fetchImpl` parameters are private test
// seams — production callers pass the function the usual public shape.
export async function createCodexResponsesReply({
  baseUrl,
  model,
  modelCapabilities = {},
  systemPrompt,
  messages,
  signal,
  enableTextStreamingOptimizations = false,
  onDelta,
  onReasoningDelta,
  onModelMetadata,
  onExecutionEvent,
  onRequestAppearance,
  providerProfile = 'default',
  // For a caller that knows what the model of its fast request accepts.
  fastReasoningEffort = DEFAULT_CODEX_FAST_REASONING_EFFORT,
  // The level the user picked for this conversation, already checked against the model.
  reasoningEffort = null,
  // `{ name, schema }`: the reply is exactly one JSON value of this shape.
  outputSchema,
  nativeWebSearchEnabled,
  cacheScope,
  functionTools,
  attempt,
  _credentialProvider = getCodexCredential,
  _fetchImpl,
} = {}) {
  const capturedHome = resolveRuntimePaths().home;
  const endpoint = resolveCodexResponsesEndpoint(baseUrl);
  const sessionId = createCodexSessionId();
  const timeoutMs = resolveCodexRequestTimeoutMs();
  const usualEffort = codexReasoningEffort(requestEnvironment().MELO_CODEX_REASONING_EFFORT);
  const isFastProfile = providerProfile === 'fast';
  const effectiveReasoningEffort = reasoningEffort || normalizeReasoningEffort(model, isFastProfile ? resolveFastCodexReasoningEffort(model, fastReasoningEffort) : usualEffort, usualEffort, modelCapabilities);
  const record = createCapabilityRecorder({ config: { authMode: 'codex', model } });
  const credential = await _credentialProvider();
  if (!credential.loggedIn) {
    if (credential.expired) {
      throw new Error('Codex login has expired. Reconnect Codex OAuth inside Melo and retry.');
    }
    throw new Error('Codex login is not available. Reconnect Codex OAuth inside Melo and retry.');
  }

  if (!credential.accountId) {
    throw new Error('Codex login is missing the ChatGPT account id.');
  }

  const checkOwner=bindProviderOwner(credential.accountId,_credentialProvider);
  const accessToken = credential.accessToken;
  const promptCacheKey = buildPromptCacheKey({
    home: capturedHome, accountId: credential.accountId, endpoint, model, scope: cacheScope, profile: providerProfile,
  }) || sessionId;
  // Whoever sends the request says whether it may search. A helper request that says nothing does not.
  const enableWebSearch = nativeWebSearchEnabled === true;
  // Design audit A2: function definitions first (stable per chat), the native
  // search after them, so a turn that searches appends to the cached prefix
  // instead of shifting every function definition.
  const tools = [...(Array.isArray(functionTools) ? functionTools : []), ...(enableWebSearch ? [CODEX_NATIVE_WEB_SEARCH_TOOL] : [])];

  const payload = {
    model,
    store: false,
    stream: true,
    instructions: systemPrompt,
    input: await buildCodexResponsesInput(messages, {signal}),
    text: { verbosity: isFastProfile ? 'low' : DEFAULT_CODEX_TEXT_VERBOSITY, ...(outputSchema ? { format: { type: 'json_schema', strict: true, ...outputSchema } } : {}) },
    include: ['reasoning.encrypted_content', ...(nativeWebSearchEnabled ? ['web_search_call.action.sources'] : [])],
    prompt_cache_key: promptCacheKey,
    ...(effectiveReasoningEffort ? { reasoning: { effort: effectiveReasoningEffort, summary: 'auto' } } : {}),
    ...(tools.length
      ? {
          tool_choice: 'auto',
          parallel_tool_calls: true,
          tools,
        }
      : {}),
  };

  await ensureFetchKeepAliveConfigured();
  const fetchFn = _fetchImpl || fetch;
  onRequestAppearance?.(payload);
  const response = await sendModelRequest(fetchFn, endpoint, {
    method: 'POST',
    headers: buildCodexResponsesHeaders({
      accessToken,
      accountId: credential.accountId,
      sessionId,
    }),
    signal: withTimeoutSignal(timeoutMs, signal),
  }, payload, attempt, 'codex-responses',checkOwner);

  if (!response.ok) {
    throw await codexHttpFailure(response);
  }

  return readCodexSseResponse(response, {
    signal,
    onModelMetadata,
    enableTextStreamingOptimizations,
    onDelta,
    onReasoningDelta,
    onExecutionEvent,
    onNativeSearch: () => record('search', { ok: true, level: 'results', provider: 'codex-native', reason: 'native-search-completed' }),
    returnToolResponse: Array.isArray(functionTools),
  });
}

// Public API function turns use the same stateless Responses continuation as
// OAuth. No provider-hosted agent runtime or server-side conversation storage.
// prompt_cache_key is an OpenAI-specific routing hint; some OpenAI-compatible
// servers reject unknown fields, so only first-party hosts (or an explicit
// MELO_PROMPT_CACHE_KEY=1) receive it (2026-10-17 audit C-5).
export function apiPromptCacheKey({ baseUrl, model, cacheScope, providerProfile = 'default', endpoint = 'api' }) {
  if (!cacheScope) return null;
  let host = '';
  try { host = new URL(String(baseUrl || '')).hostname; } catch { host = ''; }
  const firstParty = /(^|\.)openai\.com$/i.test(host);
  if (!firstParty && requestEnvironment().MELO_PROMPT_CACHE_KEY !== '1') return null;
  return buildPromptCacheKey({ home: '', accountId: '', endpoint, model, scope: cacheScope, profile: providerProfile });
}

export async function createApiResponsesReply({ baseUrl, apiKey, model, systemPrompt, messages,
  functionTools, signal, enableTextStreamingOptimizations = false, onDelta, onReasoningDelta, onModelMetadata, onExecutionEvent, onRequestAppearance, nativeWebSearchEnabled = false, maxTokens, cacheScope, providerProfile, reasoningEffort = null,
  attempt, _fetchImpl = fetch } = {}) {
  const promptCacheKey = apiPromptCacheKey({ baseUrl, model, cacheScope, providerProfile, endpoint: 'responses' });
  const payload = {
    model, instructions: systemPrompt, store: false, stream: true,
    input: await buildCodexResponsesInput(messages, { signal }),
    include: ['reasoning.encrypted_content', ...(nativeWebSearchEnabled ? ['web_search_call.action.sources'] : [])],
    ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
    ...(Number.isFinite(maxTokens) ? { max_output_tokens: maxTokens } : {}),
    ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
    ...((functionTools?.length || nativeWebSearchEnabled) ? { tools: [...(functionTools || []), ...(nativeWebSearchEnabled ? [{ type: 'web_search' }] : [])], tool_choice: 'auto', parallel_tool_calls: true } : {}),
  };
  await ensureFetchKeepAliveConfigured();
  onRequestAppearance?.(payload);
  const response = await sendModelRequest(_fetchImpl, `${normalizeBaseUrl(baseUrl).replace(/\/responses$/, '')}/responses`, {
    method: 'POST', redirect: 'error', signal: withTimeoutSignal(DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS, signal),
    headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
  }, payload, attempt, 'responses');
  if (!response.ok) {
    const raw = await response.text();
    let detail = raw, body = null;
    try { body = JSON.parse(raw); detail = extractProviderErrorMessage(body, raw); } catch {}
    throw httpFailure(`Responses request failed (${response.status}): ${detail}`, response, body);
  }
  return readCodexSseResponse(response, { signal, enableTextStreamingOptimizations, onDelta, onReasoningDelta, onExecutionEvent,
    onModelMetadata: metadata => onModelMetadata?.({ ...metadata, transport: 'responses' }),
    returnToolResponse: Array.isArray(functionTools),
  });
}

export async function discoverAvailableModels({
  authMode,
  apiProtocol,
  apiKey,
  baseUrl,
  model,
  onModelMetadata,
  signal,
}) {
  if (authMode === 'codex') {
    const catalog = await readCodexModelCatalog({ onModelMetadata });
    return uniqueModels(catalog.length ? catalog : DEFAULT_DISCOVERED_MODELS.codex, model);
  }

  const normalizedUrl = normalizeBaseUrl(baseUrl || '');
  if (!normalizedUrl) {
    return uniqueModels(DEFAULT_DISCOVERED_MODELS[authMode] || [], model);
  }

  await ensureFetchKeepAliveConfigured();
  const response = await fetch(`${normalizedUrl}/models`, {
    method: 'GET',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      ...(apiProtocol === 'anthropic' || new URL(normalizedUrl).hostname === 'api.anthropic.com' ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } : {}),
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `Model discovery failed (${response.status} ${response.statusText}): ${errorText}`,
    );
  }

  const payload = await response.json();
  onModelMetadata?.(Array.isArray(payload?.data) ? payload.data : []);
  const discovered = Array.isArray(payload?.data)
    ? payload.data
        .map(item => String(item?.id || '').trim())
        .filter(Boolean)
        .sort((left, right) => left.localeCompare(right))
    : [];

  return uniqueModels(
    discovered.length ? discovered : DEFAULT_DISCOVERED_MODELS[authMode] || [],
    model,
  );
}

// Every model request of the desktop leaves here. A layer above that reserves its own share of a budget for a
// request repeats a failed one itself, one reservation for each attempt (withModelRetry).
export const createOpenAICompatibleReply = withModelRetry(options => traceModelCall(options, createOpenAICompatibleReplyInternal));
async function createOpenAICompatibleReplyInternal(options) {
  options = { ...options, modelCapabilities: { ...normalizeModelCapabilities(options.modelCapabilities), ...resolvedModelCapabilities(connectionForModel(options), options.model) } };
  if (options.modelCapabilities?.vision === false && messagesHaveInputImages(options.messages)) throw Object.assign(new Error('This model is configured without image input. Choose a vision model or update its capabilities.'), { code: 'MODEL_VISION_DISABLED' });
  // Only a level this model declares goes out. A fast request keeps its own low setting.
  const offered = options.providerProfile !== 'fast' && reasoningLevels(options.modelCapabilities).some(level => level.effort === options.reasoningEffort);
  options.reasoningEffort = offered ? options.reasoningEffort : null;
  const fallback = reasoningAppearance(options.modelCapabilities.defaultReasoningEffort) ?? 'medium';
  let lastAppearance;
  function publishAppearance(value) {
    if (value && value !== lastAppearance) {
      lastAppearance = value;
      options.onReasoningEffort?.(value);
    }
  }
  const record = createCapabilityRecorder({ config: options });
  let metadata = {};
  // `timeoutMs` (run budget, design audit C1): the caller's remaining run
  // time caps this one request on top of the per-transport 600 s ceilings.
  const timeoutMs = Number(options.timeoutMs);
  const signal = Number.isFinite(timeoutMs) && timeoutMs > 0 ? withTimeoutSignal(timeoutMs, options.signal) : options.signal;
  const usageReservation = beginUsage(options, { estimate: options.usageEstimate });
  const attempt = {};
  const simulated = Boolean(requestEnvironment().MELO_MOCK_RESPONSE);
  let terminal = false;
  // One terminal event per actual transport attempt, including an empty
  // answer, broken stream or cancellation. Usage can exist without a reply.
  // A rejected local preparation has no wire receipt. Mocks stay marked.
  function finish(status) {
    if (terminal) return;
    terminal = true;
    let usageEntry, receipt;
    try {
      usageEntry = usageReservation?.settle(metadata.usage, status, {}, metadata.usageIncomplete);
    } finally {
      if (attempt.id || simulated) {
        const reportedModel = /^[a-z0-9._:/-]{1,150}$/i.test(metadata.reportedModel || '') ? metadata.reportedModel : '';
        receipt = {
          ...(attempt.id && { attemptId: attempt.id }),
          ...(/^[a-f0-9-]{36}$/.test(options.reservationId || '') && { reservationId: options.reservationId }),
          ...(usageReservation ? { usageRequestId: usageReservation.id, connectionId: usageReservation.connectionId, usageBilling: { cost:usageEntry?.estimated ? null : usageEntry?.cost ?? null, currency:usageEntry?.currency || null } } : {}),
          requestedModel: options.model, reportedModel, status,
          usage: metadata.usageIncomplete ? null : normalizeUsage(metadata.usage),
          ...(metadata.usageIncomplete && {usageIncomplete:true}),
          transport: metadata.transport || attempt.transport || 'simulated',
          simulated,
        };
        if (attempt.id) traceEvent('model.provider.receipt', { source: 'provider-adapter', attemptId: attempt.id,
          status, usageOrigin: receipt.usage ? 'provider' : 'unknown' }, receipt);
        options.onProviderResponse?.(receipt);
      }
    }
    return receipt;
  }
  try {
    const reply = await requestOpenAICompatibleReply({
      ...options, signal, attempt,
      onRequestAppearance: payload => publishAppearance(payloadAppearance(payload) ?? fallback),
      onModelMetadata: value => {
        publishAppearance(value?.reasoningAppearance);
        metadata = { ...metadata, ...value };
        options.onModelMetadata?.(value);
      },
    });
    const receipt = finish('completed');
    if (options.providerProfile !== 'fast') {
      const hasToolCalls = reply?.responseItems?.some(item => item.type === 'function_call')
        || reply?.message?.tool_calls?.length > 0 || reply?.content?.some?.(block => block?.type === 'tool_use');
      await record('model', { ok: Boolean(modelReplyText(reply).trim() || hasToolCalls), level: 'response', provider: options.authMode || '', ...receipt });
    }
    return reply;
  } catch (error) {
    finish(signal?.aborted || isAbortError(error) ? 'cancelled' : 'failed');
    // A reply that broke off may have said what it used. The budget of the run charges that.
    if (metadata.usage && error instanceof Error) error.reportedUsage = normalizeUsage(metadata.usage);
    if (options.providerProfile !== 'fast' && !isAbortError(error)) {
      await record('model', { ok: false, reason: 'provider-request-failed', provider: options.authMode || '' });
    }
    throw error;
  }
}

async function requestOpenAICompatibleReply({
  attempt, authMode,
  apiProtocol,
  apiKey,
  baseUrl,
  model,
  modelCapabilities = {},
  systemPrompt,
  messages,
  signal,
  enableTextStreamingOptimizations = false,
  onDelta,
  onReasoningDelta,
  onModelMetadata,
  onExecutionEvent,
  onRequestAppearance,
  providerProfile = 'default',
  fastReasoningEffort,
  reasoningEffort = null,
  outputSchema,
  nativeWebSearchEnabled,
  cacheScope,
  maxTokens,
  functionTools,
  // Tool protocol (design audit E1): which shape `functionTools` is in and
  // which transport must carry the tool turn. Absent → the historical
  // behaviour (any functionTools array means the Responses protocol).
  toolProtocol,
}) {
  if (requestEnvironment().MELO_MOCK_RESPONSE) {
    const mockReply = requestEnvironment().MELO_MOCK_RESPONSE;
    if (typeof onDelta === 'function') {
      const chunks = mockReply.match(/.{1,18}/g) || [mockReply];
      let text = '';
      for (const chunk of chunks) {
        text += chunk;
        await onDelta({
          delta: chunk,
          text,
        });
      }
    }
    return mockReply;
  }

  if (authMode === 'codex') {
    return await createCodexResponsesReply({
        attempt, baseUrl,
        model,
        modelCapabilities,
        systemPrompt,
        messages,
        signal,
        enableTextStreamingOptimizations,
        onDelta,
        onReasoningDelta,
        onModelMetadata,
        onExecutionEvent,
        onRequestAppearance,
        providerProfile,
        fastReasoningEffort,
        reasoningEffort,
        outputSchema,
        nativeWebSearchEnabled,
        cacheScope,
        functionTools,
      });
  }

  if (authMode !== 'local' && !apiKey) {
    throw new Error(
      'No API key configured. Set MELO_API_KEY, OPENAI_API_KEY, or run `melo config set apiKey ...`.',
    );
  }

  if (!normalizeBaseUrl(baseUrl)) {
    throw new Error('No base URL configured. Open Model settings and set a valid endpoint first.');
  }

  messages = await prepareVisionInputs(messages, { readResource: readAttachmentResource, signal });
  const nativeTools = Array.isArray(functionTools);
  const resolvedToolProtocol = nativeTools ? (toolProtocol || 'responses') : null;
  if (resolvedToolProtocol === 'responses' || apiProtocol === 'responses') {
    return createApiResponsesReply({ attempt, baseUrl, apiKey, model, systemPrompt, messages, functionTools, signal,
      enableTextStreamingOptimizations, onDelta, onReasoningDelta, onModelMetadata, onExecutionEvent, onRequestAppearance, nativeWebSearchEnabled, maxTokens, cacheScope, providerProfile, reasoningEffort });
  }
  const protocol = apiProtocol || (new URL(baseUrl).hostname === 'api.anthropic.com' ? 'anthropic' : 'chat-completions');
  if (protocol === 'anthropic' || resolvedToolProtocol === 'anthropic') {
    return requestAnthropicReply({ attempt, baseUrl: normalizeBaseUrl(baseUrl), apiKey, model, systemPrompt, messages: normalizeProviderMessages(messages), signal: withTimeoutSignal(DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS, signal), onDelta, onModelMetadata, onRequestAppearance, maxTokens: maxTokens ?? (providerProfile === 'fast' ? 1024 : undefined), reasoningEffort,
      ...(resolvedToolProtocol === 'anthropic' ? { tools: functionTools } : {}) });
  }

  const endpoint = `${normalizeBaseUrl(baseUrl)}/chat/completions`;
  const chatTools = resolvedToolProtocol === 'chat-completions';
  // Resolve audio_attachment parts to input_audio (base64) so models that support
  // native audio input (e.g. GPT-4o Audio, local multimodal models) can process them
  // directly instead of requiring Whisper transcription.
  const resolvedMessages = await resolveAudioAttachments(normalizeProviderMessages(messages), { signal });
  const chatPromptCacheKey = apiPromptCacheKey({ baseUrl, model, cacheScope, providerProfile, endpoint: 'chat-completions' });
  const payload = {
    ...fastGenerationOptions({ model, baseUrl, maxTokens, providerProfile, modelCapabilities }),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      // Tool protocol (E1): assistant `tool_calls` are echoed exactly as
      // received and each result becomes one `{role:'tool'}` message.
      ...resolvedMessages.flatMap(message => renderToolMessage(message, 'chat-completions') || [message]),
    ],
    ...(typeof onDelta === 'function' ? { stream: true } : {}),
    ...(chatPromptCacheKey ? { prompt_cache_key: chatPromptCacheKey } : {}),
    ...(chatTools && functionTools.length ? { tools: functionTools, tool_choice: 'auto' } : {}),
  };

  await ensureFetchKeepAliveConfigured();
  onRequestAppearance?.(payload);
  const response = await sendModelRequest(fetch, endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    signal: withTimeoutSignal(DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS, signal),
  }, payload, attempt, 'chat-completions');

  if (!response.ok) {
    const rawError = await response.text();
    let message = rawError, body = null;
    try {
      body = JSON.parse(rawError);
      message = extractProviderErrorMessage(body, rawError);
    } catch {}
    throw httpFailure(`Provider request failed (${response.status} ${response.statusText}): ${message}`, response, body);
  }

  const responseType = response.headers.get('content-type') || '';
  if (typeof onDelta === 'function' && responseType.includes('text/event-stream')) {
    return readChatCompletionsSseResponse(response, { signal, enableTextStreamingOptimizations, onDelta, onModelMetadata, returnToolResponse: chatTools });
  }

  const json = await response.json();
  onModelMetadata?.({ ...(payloadAppearance(json) ? { reasoningAppearance: payloadAppearance(json) } : {}), reportedModel: json.model || '', responseId: json.id || '', usage: json.usage, finishReason: json.choices?.[0]?.finish_reason });
  if (json?.error != null) throw new Error('Provider completion reported an error. No tool calls were executed.');
  assertChatReceipts(json);
  if (chatTools) return chatCompletionsToolReply(json, { onDelta, signal });
  const assistantText = extractAssistantText(json);
  if (typeof onDelta === 'function') {
    await onDelta({
      delta: assistantText,
      text: assistantText,
    });
  }
  return assistantText;
}

// Non-streaming chat-completions reply in the tool protocol: `{ protocol:
// 'chat-completions', text, message }` where `message` is the assistant
// message exactly as the provider returned it (echoed back in history).
async function chatCompletionsToolReply(json, { onDelta, signal } = {}) {
  const choice = json?.choices?.[0];
  const message = choice?.message && typeof choice.message === 'object' ? choice.message : null;
  const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  if (message?.tool_calls != null && !Array.isArray(message.tool_calls)) throw new Error('Malformed tool calls.');
  validateChatCompletion(choice?.finish_reason, toolCalls.length > 0);
  assertWireArguments(toolCalls);
  const text = normalizeMessageContent(message?.content);
  if (!text && !toolCalls.length) throw emptyFailure('Provider returned an empty response without a final reply.');
  if (typeof onDelta === 'function' && text) await onDelta({ delta: text, text });
  signal?.throwIfAborted();
  return { protocol: 'chat-completions', text, message: { ...message, role: 'assistant' } };
}
