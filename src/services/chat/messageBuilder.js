import { IMAGE_FOLLOW_UP_PATTERN } from '../../shared/imageRequestIntent.js';
export { IMAGE_FOLLOW_UP_PATTERN, IMAGE_EDIT_INTENT_PATTERN, IMAGE_GEN_INTENT_PATTERN,
  detectImageEditIntent, detectImageIntent } from '../../shared/imageRequestIntent.js';
// Build the model-facing message window from a chat object.
//
// This is sub-phase 7d-1 of the desktopStore decomposition: pull the pure
// "chat → array of { role, content } messages the model sees" pipeline out
// of desktopStore. That pipeline comprises:
//
//   1. A token-bounded sliding window over recent messages, anchored at
//      whatever compact boundary the memory subsystem established.
//   2. Rich-media carry-forward: if the *latest* user turn is a short
//      follow-up like "放大看一下" / "transcribe this", and the previous
//      user turn carried an image / audio / video / link, splice that
//      media into the latest turn so the model can reason about it.
//   3. Historical rich-media stripping: older user turns get their heavy
//      attachments dropped before they hit the window, so we don't resend
//      megabytes of images every turn for no reason.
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

// ────────────────────────────────────────────────────────────────────────────
// Follow-up detection patterns (EN + ZH)
// ────────────────────────────────────────────────────────────────────────────
//
// When a user says "放大看一下" with no attachments in this turn but the
// previous turn had an image, we want to carry the image forward so the
// model can actually respond. These patterns define what "clearly a
// follow-up about the previous media" looks like.

export function isProviderFailureAssistantMessage(message) {
  if (message?.role !== 'assistant') {
    return false;
  }
  return shouldSuppressAssistantContextText(messageVisibleText(message));
}

export const AUDIO_FOLLOW_UP_PATTERN = /(?:\b(?:audio|voice|recording|recordings|voice note|voicemail|transcript|transcribe|what(?:'s| is) being said|what did (?:he|she|they) say|listen to (?:it|this)|what does the audio say)\b|语音|音频|录音|这段语音|这段音频|这段录音|录音里|语音里|音频里|说了什么|讲了什么|转写|听一下|听听|再听一下)/i;
export const VIDEO_FOLLOW_UP_PATTERN = /(?:\b(?:video|clip|footage|scene|what(?:'s| is) in the video|what does the video say|what happens in the video|watch (?:it|this))\b|视频|录像|片段|这段视频|这个视频|视频里|画面里|视频说了什么|视频讲了什么|视频里有什么|再看一下视频)/i;
export const LINK_FOLLOW_UP_PATTERN = /(?:\b(?:link|url|article|page|webpage|website|site|post|post says|summari[sz]e (?:this|that) link|what does this link say|what does the article say|what is on the page)\b|链接|这个链接|那个链接|链接里|文章里|网页里|页面里|这篇文章|这个页面|这个网页|总结一下链接|链接讲了什么|文章讲了什么|页面讲了什么)/i;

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
// Follow-up carry-forward detection
// ────────────────────────────────────────────────────────────────────────────

export function followUpPatternForSourceMessage(sourceMessage) {
  const attachments = modelRichMediaAttachments(sourceMessage);
  const kinds = new Set(attachments.map(a => String(a?.kind || '').toLowerCase()));
  if (kinds.has('image')) return IMAGE_FOLLOW_UP_PATTERN;
  if (kinds.has('audio')) return AUDIO_FOLLOW_UP_PATTERN;
  if (kinds.has('video')) return VIDEO_FOLLOW_UP_PATTERN;
  if (kinds.has('link'))  return LINK_FOLLOW_UP_PATTERN;
  return null;
}

/**
 * True when the latest user turn is a short follow-up clearly referring to
 * media attached in an earlier (nearby) turn. Capped at 4 turns back so a
 * reference to "that image" doesn't reach all the way to an unrelated
 * image from 20 turns ago.
 */
export function shouldCarryForwardRecentMedia(messages, latestIndex, sourceIndex) {
  if (latestIndex <= 0 || sourceIndex < 0 || sourceIndex >= latestIndex) return false;
  if (latestIndex - sourceIndex > 4) return false;

  const latestText = messageVisibleText(messages[latestIndex]).trim();
  if (!latestText) return false;

  const followUpPattern = followUpPatternForSourceMessage(messages[sourceIndex]);
  return followUpPattern ? followUpPattern.test(latestText) : false;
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
 * Clone `message` with all rich-media attachments + extracted-media entries
 * stripped. Applied to historical user turns before they enter the model
 * window so we don't resend the same image / audio / video every turn.
 */
export function stripHistoricalRichMediaFromMessage(message) {
  const attachments = normalizeMessageAttachments(message?.attachments);
  const richAttachments = attachments.filter(a =>
    RICH_MEDIA_ATTACHMENT_KINDS.has(String(a?.kind || '').toLowerCase()),
  );
  const hasExtractedMedia = normalizeExtractedMedia(message?.extractedMedia).length > 0;
  if (!richAttachments.length && !hasExtractedMedia) return message;

  return {
    ...message,
    attachments: attachments.filter(a =>
      !RICH_MEDIA_ATTACHMENT_KINDS.has(String(a?.kind || '').toLowerCase()),
    ),
    extractedMedia: [],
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
  const text = `${senderPrefix}${messageVisibleText(message).trim()}`.trim();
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
 *   - rich-media carry-forward from a nearby prior user turn when the
 *     latest turn is a follow-up without its own media,
 *   - historical rich-media stripping for older user turns.
 */
// Weak metadata never enters provider payloads or JSON serialization.
const sourceIds = new WeakMap(), resumed = new WeakSet();
/** The messages for planning, where a confirmation that only resumed a task is marked as one. The mark never reaches a provider. */
export const planningMessages = messages => messages.map(message => resumed.has(message) ? { ...message, metadata: { resumesTask: true } } : message);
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
  if (!protocol || message?.role !== 'assistant') return [];
  const chain = message?.metadata?.toolChain;
  if (!chain || !Array.isArray(chain.turns) || !chain.turns.length) return [];
  // Bug audit T18: ids repeated across replies (XML `call_001`, synthesized
  // `call_<n>`) are re-minted per message so the request never carries
  // duplicate call ids.
  const idPrefix = `r${String(message.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12)}`;
  try { return toolChainToMessages(chain, protocol, { idPrefix, seenIds }); } catch { return []; }
}

/** `refersToPrevious`: whether the interpretation found that the message is about an earlier attachment; null leaves it to the words. */
export function buildModelMessagesFromChat(chat, { windowTokens, toolChainProtocol = null, refersToPrevious = null } = {}) {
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

  const latestIndex = messages.length - 1;
  let carryForwardSourceIndex = -1;

  if (latestIndex >= 0 && messages[latestIndex]?.role === 'user') {
    const latestMedia = modelRichMediaAttachments(messages[latestIndex]);
    if (!latestMedia.length) {
      for (let index = latestIndex - 1; index >= 0; index -= 1) {
        if (messages[index]?.role !== 'user') continue;
        if (!modelRichMediaAttachments(messages[index]).length) continue;
        carryForwardSourceIndex = (typeof refersToPrevious === 'boolean' ? refersToPrevious && latestIndex - index <= 4 : shouldCarryForwardRecentMedia(messages, latestIndex, index))
          ? index
          : -1;
        break;
      }
    }
  }

  const replayedCallIds = new Set();
  return messages.flatMap((message, index) => {
    let effectiveMessage = message;
    if (index === latestIndex && message?.role === 'user' && carryForwardSourceIndex >= 0) {
      effectiveMessage = mergeRichMediaContextIntoMessage(message, messages[carryForwardSourceIndex]);
    } else if (index !== latestIndex && message?.role === 'user') {
      effectiveMessage = stripHistoricalRichMediaFromMessage(message);
    }
    const modelMessage = {
      role: message.role,
      content: messageToModelContent(effectiveMessage, { includeSenderPrefix: isGroupChat }),
    };
    sourceIds.set(modelMessage,message.id);
    if (message.metadata?.resumesTask === true) resumed.add(modelMessage);
    // Chain messages carry no source id of their own: the prose message that
    // follows them already stands for the persisted assistant message.
    return [...toolChainHistoryMessages(message, toolChainProtocol, replayedCallIds), modelMessage];
  });
}
