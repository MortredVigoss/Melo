// Build the model-facing message window from a chat object.
//
// This is sub-phase 7d-1 of the desktopStore decomposition: pull the pure
// "chat → array of { role, content } messages the model sees" pipeline out
// of desktopStore. That pipeline comprises:
//
//   1. A token-bounded sliding window over recent messages, anchored at
//      whatever compact boundary the memory subsystem established.
//   2. Earlier media: when a reading found that the latest message is about
//      an earlier picture, recording, video or link, that media joins it.
//      When nobody has read the message, the exchange before it stays as it
//      was, so the model sees what "放大看一下" can mean.
//   3. Older user turns lose their media before they reach the window, so
//      megabytes of pictures are not sent again every turn. A line says what
//      was there.
//   4. Serialization: each message becomes a { role, content } pair where
//      content is either a plain string (text-only) or a structured multi-
//      part array (text + attachments + extracted-media context).
//
// Everything here is pure. `chat` and `message` shapes are read; no state
// mutation, no I/O. Tests inject in-memory chat fixtures — no desktopStore
// boot required.
//
// Callers: desktopStore.buildModelMessagesFromChat re-exports the entry
// point; future chatExecutionService (sub-phase 7d-5) will consume it
// directly.

import { buildRecentWindow } from '../../memory/contextWindow.js';
import { messageForModel, questionOf } from '../../../shared/agent/choices.js';
import {
  normalizeMessageAttachments,
} from '../../shared/helpers.js';
import {
  normalizeExtractedMedia,
  renderExtractedMediaContext,
} from '../../media/index.js';
import { messageVisibleText } from '../../domain/message/messageBlocks.js';
import { shouldSuppressAssistantContextText } from '../../domain/chat/contextFilters.js';
import { toolChainToMessages } from '../../tools/toolProtocol.js';

// ────────────────────────────────────────────────────────────────────────────
// Attachment classification constants
// ────────────────────────────────────────────────────────────────────────────

// URL schemes the model is actually able to consume for each media kind.
// Anything outside these patterns (local file paths, signed-but-expired
// workspace URLs, base64-less data URIs) gets dropped rather than handed
// to the model half-broken.
export const MODEL_IMAGE_ATTACHMENT_PATTERN = /^(https?:\/\/|data:image\/)/i;
export const MODEL_AUDIO_ATTACHMENT_PATTERN = /^(https?:\/\/|data:audio\/)/i;
export const MODEL_VIDEO_ATTACHMENT_PATTERN = /^(https?:\/\/|data:video\/)/i;
export const MODEL_LINK_ATTACHMENT_PATTERN = /^https?:\/\//i;

export const RICH_MEDIA_ATTACHMENT_KINDS = new Set(['image', 'audio', 'video', 'link']);

export function isProviderFailureAssistantMessage(message) {
  if (message?.role !== 'assistant') {
    return false;
  }
  return shouldSuppressAssistantContextText(messageVisibleText(message));
}

// ────────────────────────────────────────────────────────────────────────────
// Attachment summarization
// ────────────────────────────────────────────────────────────────────────────

/**
 * Plain-text summary of a list of attachments, suitable for inclusion in a
 * prompt. One line per attachment: `- Image: label (url)`. Data URIs get
 * their URL omitted so we don't splatter base64 into the prompt.
 */
// Moved byte-for-byte to domain/chat/attachmentSummary.js (audit A-4) so the
// memory layer can use it without importing services/. Re-exported here for
// existing importers.
import { summarizeAttachmentsForPrompt } from '../../domain/chat/attachmentSummary.js';
export { summarizeAttachmentsForPrompt };

// ────────────────────────────────────────────────────────────────────────────
// Rich-media filtering
// ────────────────────────────────────────────────────────────────────────────

/**
 * Return the subset of `message.attachments` that the model can actually
 * consume — rich-media kinds (image / audio / video / link) whose URL
 * matches the appropriate scheme pattern.
 */
export function modelRichMediaAttachments(message) {
  return normalizeMessageAttachments(message?.attachments).filter(attachment => {
    const kind = String(attachment?.kind || '').toLowerCase();
    if (!RICH_MEDIA_ATTACHMENT_KINDS.has(kind)) return false;

    const url = String(attachment?.url || '');
    if (kind === 'image') return MODEL_IMAGE_ATTACHMENT_PATTERN.test(url);
    if (kind === 'audio') return MODEL_AUDIO_ATTACHMENT_PATTERN.test(url);
    if (kind === 'video') return MODEL_VIDEO_ATTACHMENT_PATTERN.test(url);
    if (kind === 'link') return MODEL_LINK_ATTACHMENT_PATTERN.test(url);
    return false;
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Rich-media merge / strip
// ────────────────────────────────────────────────────────────────────────────

/**
 * Clone `message` with `sourceMessage`'s rich-media attachments + extracted
 * media spliced in, deduplicated against whatever's already on the target.
 * Used when carrying media forward into a follow-up turn.
 */
export function mergeRichMediaContextIntoMessage(message, sourceMessage) {
  const targetAttachments = normalizeMessageAttachments(message?.attachments);
  const sourceMediaAttachments = modelRichMediaAttachments(sourceMessage);

  const seenUrls = new Set(
    targetAttachments
      .filter(a => RICH_MEDIA_ATTACHMENT_KINDS.has(String(a?.kind || '').toLowerCase()))
      .map(a => String(a.url || '').trim())
      .filter(Boolean),
  );
  const mergedMediaAttachments = sourceMediaAttachments.filter(a => {
    const url = String(a.url || '').trim();
    return url && !seenUrls.has(url);
  });

  const targetExtractedMedia = normalizeExtractedMedia(message?.extractedMedia);
  const sourceExtractedMedia = normalizeExtractedMedia(sourceMessage?.extractedMedia);
  const seenKeys = new Set(
    targetExtractedMedia.map(entry =>
      `${entry.attachmentId || ''}::${entry.kind}::${String(entry.text || '').slice(0, 120)}`,
    ),
  );
  const mergedExtractedMedia = sourceExtractedMedia.filter(entry => {
    const key = `${entry.attachmentId || ''}::${entry.kind}::${String(entry.text || '').slice(0, 120)}`;
    return !seenKeys.has(key);
  });

  if (!mergedMediaAttachments.length && !mergedExtractedMedia.length) return message;

  return {
    ...message,
    attachments: [...targetAttachments, ...mergedMediaAttachments],
    extractedMedia: [...targetExtractedMedia, ...mergedExtractedMedia],
  };
}

/**
 * Clone `message` without its rich media. Applied to earlier user turns before they enter the window. What was
 * there is named, so the model knows of it and can take a picture up again by that name (`image` tool, view).
 * `pictures` drops the pictures only: a transcript costs little and any model can read it.
 */
export function stripHistoricalRichMediaFromMessage(message, { pictures = false } = {}) {
  const attachments = normalizeMessageAttachments(message?.attachments);
  const extracted = normalizeExtractedMedia(message?.extractedMedia);
  const drops = attachment => { const kind = String(attachment?.kind || '').toLowerCase(); return pictures ? kind === 'image' : RICH_MEDIA_ATTACHMENT_KINDS.has(kind); };
  const dropped = attachments.filter(drops);
  if (!dropped.length && !extracted.length) return message;
  // A link stands in the text of its message.
  const names = dropped.filter(row => row.kind !== 'link').map(row => `${row.kind} "${row.label || row.fileName || 'unnamed'}"`);
  return {
    ...message,
    attachments: attachments.filter(row => !drops(row)),
    extractedMedia: pictures ? extracted.map(entry => entry?.metadata?.keyframes ? { ...entry, metadata: { ...entry.metadata, keyframes: [] } } : entry) : [],
    ...(names.length ? { earlierMedia: names } : {}),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Message → model content serialization
// ────────────────────────────────────────────────────────────────────────────

/**
 * Convert a single chat message into the `content` field of the model
 * message payload. Text-only messages become a plain string; anything
 * with attachments or extracted media returns a structured array of
 * content parts the model can render.
 *
 * This is a faithful port of the original desktopStore implementation —
 * intro-text fallback phrasing, nested `audio_attachment` / `video_attachment`
 * wrapper shape, "Additional attachments:" label, and single-text-part
 * collapse behavior are all preserved so callers see identical output.
 */
export function messageToModelContent(message, { includeSenderPrefix = false } = {}) {
  const attachments = normalizeMessageAttachments(message?.attachments);
  const extractedMedia = normalizeExtractedMedia(message?.extractedMedia);
  const senderPrefix =
    includeSenderPrefix && message?.role === 'user' && message?.senderName
      ? `[${message.senderName}]: `
      : '';
  const text = [`${senderPrefix}${messageVisibleText(message).trim()}`.trim(),
    message?.earlierMedia?.length ? `[Supplied with this message, not shown again: ${message.earlierMedia.join(', ')}]` : ''].filter(Boolean).join('\n');
  if (!attachments.length && !extractedMedia.length) {
    return text;
  }

  const contentParts = [];
  const imageAttachments = attachments.filter(attachment =>
    attachment.kind === 'image' &&
    /^(https?:\/\/|data:image\/)/i.test(attachment.url),
  );
  const audioAttachments = attachments.filter(attachment =>
    attachment.kind === 'audio' &&
    /^(https?:\/\/|data:audio\/)/i.test(attachment.url),
  );
  const videoAttachments = attachments.filter(attachment =>
    attachment.kind === 'video' &&
    /^(https?:\/\/|data:video\/)/i.test(attachment.url),
  );
  const nonImageAttachments = attachments.filter(attachment => attachment.kind !== 'image');
  const attachmentSummary = summarizeAttachmentsForPrompt(nonImageAttachments);
  const mediaContext = renderExtractedMediaContext(extractedMedia, {
    maxItems: 4,
    maxCharsPerItem: 1400,
  });

  const introText = text ||
    (imageAttachments.length
      ? 'Please consider the attached image context.'
      : 'Please consider the attached context.');
  if (introText) {
    contentParts.push({ type: 'text', text: introText });
  }

  for (const attachment of imageAttachments) {
    contentParts.push({
      type: 'image_url',
      image_url: {
        url: attachment.url,
      },
    });
  }

  for (const attachment of audioAttachments) {
    contentParts.push({
      type: 'audio_attachment',
      audio_attachment: {
        url: attachment.url,
        mimeType: attachment.mimeType,
        fileName: attachment.fileName,
      },
    });
  }

  const emittedKeyframes = new Set();
  const pushKeyframeParts = (entry) => {
    const keyframes = Array.isArray(entry?.metadata?.keyframes)
      ? entry.metadata.keyframes
      : [];
    for (const dataUrl of keyframes) {
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) continue;
      if (emittedKeyframes.has(dataUrl)) continue;
      emittedKeyframes.add(dataUrl);
      contentParts.push({
        type: 'image_url',
        image_url: { url: dataUrl },
      });
    }
  };

  for (const attachment of videoAttachments) {
    // Phase 2: if videoExtractor managed to pull keyframes for this attachment,
    // emit them as image_url parts so the model actually sees the picture
    // (alongside the transcript that lands as text via mediaContext below).
    // Falls back gracefully when no keyframes were captured (no ffmpeg, very
    // short clip, ffprobe failure, etc.) — model just gets the transcript.
    const matchedEntry = extractedMedia.find(
      e => e?.attachmentId && attachment.id && e.attachmentId === attachment.id,
    );
    pushKeyframeParts(matchedEntry);

    contentParts.push({
      type: 'video_attachment',
      video_attachment: {
        url: attachment.url,
        mimeType: attachment.mimeType,
        fileName: attachment.fileName,
      },
    });
  }

  // Social links can expose direct video URLs during preview extraction.
  // Those remain link attachments (not video attachments), so emit any
  // keyframes captured on extractedMedia directly here.
  for (const entry of extractedMedia) {
    pushKeyframeParts(entry);
  }

  if (attachmentSummary) {
    contentParts.push({
      type: 'text',
      text: `Additional attachments:\n${attachmentSummary}`,
    });
  }

  if (mediaContext) {
    contentParts.push({
      type: 'text',
      text: mediaContext,
    });
  }

  return contentParts.length === 1 && contentParts[0].type === 'text'
    ? contentParts[0].text
    : contentParts;
}

// ────────────────────────────────────────────────────────────────────────────
// The main entry point: build a model-ready message window from a chat
// ────────────────────────────────────────────────────────────────────────────

/**
 * Produce the array of `{ role, content }` messages the model should see
 * for a given chat. Applies:
 *   - compact-boundary anchoring (drops already-summarised history),
 *   - token-bounded sliding window,
 *   - earlier media, when the latest turn is about it or may be,
 *   - historical rich-media stripping for older user turns.
 */
// Weak metadata never enters provider payloads or JSON serialization.
const sourceIds = new WeakMap(), resumed = new WeakSet(), questions = new WeakMap();
/** The messages for planning, where a confirmation that only resumed a task and a question to the user are marked as such. The marks never reach a provider. */
export const planningMessages = messages => messages.map(message => resumed.has(message) ? { ...message, metadata: { resumesTask: true } }
  : questions.has(message) ? { ...message, choices: questions.get(message) } : message);
export function modelMessageSourceIds(messages) { return messages.map(message=>sourceIds.get(message)).filter(Boolean); }

/**
 * Protocol adapter (design audit E1): an assistant message that ran tools
 * carries a protocol-neutral `metadata.toolChain` record. When the caller
 * passes `toolChainProtocol`, the record is rendered back into that
 * protocol's loop messages (Responses items, Anthropic tool_use/tool_result
 * blocks, chat-completions tool_calls/tool messages or XML text) and placed
 * before the final prose of that reply, so a chat can be continued after
 * switching provider. Without the option the history stays prose-only (the
 * pre-E1 behaviour). Call ids never leave the chat that produced them: only
 * this chat's own messages are read here.
 */
function toolChainHistoryMessages(message, protocol, seenIds) {
  // The scoped pending-work record is the only route for a question's
  // private tool history, even with cross-protocol replay enabled.
  if (!protocol || message?.role !== 'assistant' || message.choices?.kind === 'question') return [];
  const chain = message?.metadata?.toolChain;
  if (!chain || !Array.isArray(chain.turns) || !chain.turns.length) return [];
  // Bug audit T18: ids repeated across replies (XML `call_001`, synthesized
  // `call_<n>`) are re-minted per message so the request never carries
  // duplicate call ids.
  const idPrefix = `r${String(message.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12)}`;
  try { return toolChainToMessages(chain, protocol, { idPrefix, seenIds }); } catch { return []; }
}

/**
 * `refersToPrevious`: whether a reading found that the message is about an earlier attachment; null when nobody has
 * read it. `seesPictures`: whether the connection takes pictures; without it only the words of earlier media stay.
 */
export function buildModelMessagesFromChat(chat, { windowTokens, toolChainProtocol = null, refersToPrevious = null, seesPictures = true } = {}) {
  const isGroupChat = chat?.chatType === 'group' || chat?.chatType === 'supergroup';
  const allMessages = Array.isArray(chat?.messages) ? chat.messages : [];

  // Token-bounded sliding window (replaces the old hard slice(-12)). When a
  // compact summary exists, only consider messages AFTER the compact
  // boundary so we don't re-send already-summarised history.
  let candidateMessages = allMessages;
  const boundaryId = chat?.compactBoundaryMessageId;
  if (boundaryId) {
    const boundaryIdx = allMessages.findIndex(m => m.id === boundaryId);
    if (boundaryIdx >= 0) {
      candidateMessages = allMessages.slice(boundaryIdx + 1);
    }
  }

  // The window budget comes from resolveContextBudget so it moves with the
  // request fitter and the compaction trigger instead of a fixed 60k.
  const messages = buildRecentWindow(
    candidateMessages.filter(message => !isProviderFailureAssistantMessage(message)),
    windowTokens,
  );

  // The earlier exchange that supplied media last, if it is near enough to be what the message is about.
  const latestIndex = messages.length - 1, latest = messages[latestIndex];
  let source = -1;
  if (latest?.role === 'user' && refersToPrevious !== false && !modelRichMediaAttachments(latest).length) {
    source = messages.findLastIndex((message, index) => index < latestIndex && message?.role === 'user' &&
      (refersToPrevious === null || modelRichMediaAttachments(message).length > 0));
    if (latestIndex - source > 4) source = -1;
  }

  const replayedCallIds = new Set();
  return messages.flatMap((message, index) => {
    let effectiveMessage = message;
    if (index === latestIndex && source >= 0 && refersToPrevious) {
      effectiveMessage = mergeRichMediaContextIntoMessage(message, messages[source]);
    } else if (index !== latestIndex && message?.role === 'user' && !(index === source && refersToPrevious === null && seesPictures)) {
      effectiveMessage = stripHistoricalRichMediaFromMessage(message, { pictures: index === source && refersToPrevious === null });
    }
    const content = messageToModelContent(effectiveMessage, { includeSenderPrefix: isGroupChat }), question = questionOf(message);
    const modelMessage = { role: message.role, content: question && typeof content === 'string' ? messageForModel(content, question) : content };
    sourceIds.set(modelMessage,message.id);
    if (question) questions.set(modelMessage, question);
    if (message.metadata?.resumesTask === true) resumed.add(modelMessage);
    // Chain messages carry no source id of their own: the prose message that
    // follows them already stands for the persisted assistant message.
    return [...toolChainHistoryMessages(message, toolChainProtocol, replayedCallIds), modelMessage];
  });
}
