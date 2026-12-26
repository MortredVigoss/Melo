// Tests for messageBuilder. All pure — zero state, zero disk — which is
// exactly what the 7d-1 extraction buys us: the hairy model-window logic
// can now be exercised with tiny in-memory chat fixtures.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildModelMessagesFromChat,
  messageToModelContent,
  modelRichMediaAttachments,
  mergeRichMediaContextIntoMessage,
  stripHistoricalRichMediaFromMessage,
  summarizeAttachmentsForPrompt,
  isProviderFailureAssistantMessage,
  RICH_MEDIA_ATTACHMENT_KINDS,
} from './messageBuilder.js';

// ─── Fixtures ───────────────────────────────────────────────────────────────

let msgCounter = 0;
function msg(role, text, { attachments = [], extractedMedia = [], senderName } = {}) {
  msgCounter += 1;
  const m = {
    id: `m${msgCounter}`,
    role,
    createdAt: new Date(2026, 0, 1, 0, msgCounter).toISOString(),
    blocks: [{ kind: 'text', text }],
    attachments,
    extractedMedia,
  };
  if (senderName) m.senderName = senderName;
  return m;
}

const imageAttachment = {
  id: 'img-1',
  kind: 'image',
  url: 'https://example.com/cat.png',
  title: 'A cat',
};

const audioAttachment = {
  id: 'a-1',
  kind: 'audio',
  url: 'https://example.com/voice.ogg',
  fileName: 'voice.ogg',
};

// ═══════════════════════════════════════════════════════════════════════════
// summarizeAttachmentsForPrompt
// ═══════════════════════════════════════════════════════════════════════════

test('summarizeAttachmentsForPrompt: empty list → empty string', () => {
  assert.equal(summarizeAttachmentsForPrompt([]), '');
});

test('summarizeAttachmentsForPrompt: shows label + URL, skips URL for data: URIs', () => {
  const out = summarizeAttachmentsForPrompt([
    { kind: 'image', title: 'Cat', url: 'https://example.com/cat.png' },
    { kind: 'audio', fileName: 'voice.ogg', url: 'data:audio/ogg;base64,AAAA' },
  ]);
  assert.match(out, /- Image: Cat \(https:\/\/example\.com\/cat\.png\)/);
  assert.match(out, /- Audio: voice\.ogg/);
  // data: URIs should NOT splat their base64 body into the prompt.
  assert.doesNotMatch(out, /base64/);
});

// ═══════════════════════════════════════════════════════════════════════════
// modelRichMediaAttachments
// ═══════════════════════════════════════════════════════════════════════════

test('modelRichMediaAttachments: keeps https image, drops file:// image (unsupported scheme)', () => {
  const message = {
    attachments: [
      { kind: 'image', url: 'https://example.com/a.png' },
      { kind: 'image', url: 'file:///local/b.png' }, // unsupported scheme
    ],
  };
  const out = modelRichMediaAttachments(message);
  // file:// image gets filtered out by MODEL_IMAGE_ATTACHMENT_PATTERN.
  assert.ok(out.every(a => a.url !== 'file:///local/b.png'));
  assert.ok(out.some(a => a.url === 'https://example.com/a.png'));
});

test('modelRichMediaAttachments: data:image/ is kept, data:text/ is dropped (wrong kind)', () => {
  const out = modelRichMediaAttachments({
    attachments: [
      { kind: 'image', url: 'data:image/png;base64,AAAA' },
      { kind: 'image', url: 'data:text/plain;base64,BBBB' }, // wrong data scheme
    ],
  });
  assert.equal(out.length, 1);
});

test('modelRichMediaAttachments: covers audio/video/link URL patterns', () => {
  const out = modelRichMediaAttachments({
    attachments: [
      { kind: 'audio', url: 'https://example.com/a.ogg' },
      { kind: 'video', url: 'data:video/mp4;base64,AAAA' },
      { kind: 'link', url: 'https://example.com/page' },
    ],
  });
  assert.equal(out.length, 3);
});

// ═══════════════════════════════════════════════════════════════════════════
// mergeRichMediaContextIntoMessage / stripHistoricalRichMediaFromMessage
// ═══════════════════════════════════════════════════════════════════════════

test('mergeRichMediaContextIntoMessage: dedupes by URL', () => {
  const target = { attachments: [imageAttachment], extractedMedia: [] };
  const source = { attachments: [imageAttachment, audioAttachment], extractedMedia: [] };
  const merged = mergeRichMediaContextIntoMessage(target, source);
  assert.equal(merged.attachments.length, 2); // target image + audio from source
  assert.ok(merged.attachments.some(a => a.kind === 'audio'));
  // No duplicate image:
  assert.equal(merged.attachments.filter(a => a.kind === 'image').length, 1);
});

test('mergeRichMediaContextIntoMessage: no new media → returns same reference', () => {
  const target = { attachments: [imageAttachment], extractedMedia: [] };
  const source = { attachments: [imageAttachment], extractedMedia: [] };
  const merged = mergeRichMediaContextIntoMessage(target, source);
  // When nothing new to merge, the fn returns the target unchanged (no clone).
  assert.equal(merged, target);
});

test('stripHistoricalRichMediaFromMessage: drops rich kinds + clears extractedMedia', () => {
  // NB: normalizeMessageAttachments coerces unknown kinds to 'link' (which
  // IS a rich kind), so there's no easy "non-rich survivor" we can plant.
  // Asserting the core contract — all rich kinds gone, extractedMedia
  // cleared — is what matters.
  const message = {
    attachments: [imageAttachment, audioAttachment],
    extractedMedia: [{ kind: 'image', text: 'alt' }],
  };
  const stripped = stripHistoricalRichMediaFromMessage(message);
  assert.ok(
    stripped.attachments.every(a => !RICH_MEDIA_ATTACHMENT_KINDS.has(a.kind)),
    'no rich-media attachments should survive',
  );
  assert.deepEqual(stripped.extractedMedia, []);
});

test('stripHistoricalRichMediaFromMessage: message with no attachments or media → returns same reference', () => {
  // Truly empty attachments is the only input shape that reliably skips the
  // clone — unknown kinds get normalized to 'link' (rich) and trigger it.
  const message = { attachments: [], extractedMedia: [] };
  assert.equal(stripHistoricalRichMediaFromMessage(message), message);
});

// ═══════════════════════════════════════════════════════════════════════════
// messageToModelContent
// ═══════════════════════════════════════════════════════════════════════════

test('messageToModelContent: text-only returns a string', () => {
  const out = messageToModelContent(msg('user', 'hello'));
  assert.equal(out, 'hello');
});

test('messageToModelContent: user + image → structured parts with text + image_url', () => {
  const out = messageToModelContent(msg('user', 'Look at this', { attachments: [imageAttachment] }));
  assert.ok(Array.isArray(out));
  assert.equal(out[0].type, 'text');
  assert.equal(out[0].text, 'Look at this');
  assert.ok(out.some(p => p.type === 'image_url' && p.image_url.url === imageAttachment.url));
});

test('messageToModelContent: group chat includeSenderPrefix prepends [name]: to user text', () => {
  const out = messageToModelContent(
    msg('user', 'hello', { senderName: 'Alice' }),
    { includeSenderPrefix: true },
  );
  assert.equal(out, '[Alice]: hello');
});

// Phase 2: video keyframes ride along on extractedMedia.metadata.keyframes.
// messageToModelContent must promote each frame to a real image_url part so
// the vision model actually sees the picture, not just hear the transcript.
test('messageToModelContent: video attachment + keyframes → image_url parts emitted', () => {
  const videoAttachment = {
    id: 'vid-1',
    kind: 'video',
    url: 'https://example.com/clip.mp4',
    fileName: 'clip.mp4',
    mimeType: 'video/mp4',
  };
  const dataUrl1 = 'data:image/jpeg;base64,/9j/4AAQAAAA';
  const dataUrl2 = 'data:image/jpeg;base64,/9j/4BBQBBBB';
  const out = messageToModelContent(
    msg('user', 'What is in this clip?', {
      attachments: [videoAttachment],
      extractedMedia: [{
        attachmentId: 'vid-1',
        kind: 'transcript',
        text: 'spoken: hello world',
        metadata: { keyframes: [dataUrl1, dataUrl2], source: 'video-audio-transcript' },
      }],
    }),
  );
  assert.ok(Array.isArray(out));
  const imageUrls = out.filter(p => p.type === 'image_url').map(p => p.image_url.url);
  assert.deepEqual(imageUrls, [dataUrl1, dataUrl2]);
  // Image_url parts must precede the video_attachment shell so the model
  // sees them before the (eventually-dropped) video stub.
  const firstImageIdx = out.findIndex(p => p.type === 'image_url');
  const videoIdx = out.findIndex(p => p.type === 'video_attachment');
  assert.ok(firstImageIdx >= 0 && videoIdx > firstImageIdx, 'image_url before video_attachment');
});

test('messageToModelContent: link-extracted social video keyframes → image_url parts emitted', () => {
  const out = messageToModelContent(
    msg('user', '分析这个抖音链接', {
      attachments: [
        { id: 'link-1', kind: 'link', url: 'https://v.douyin.com/abc/' },
      ],
      extractedMedia: [{
        attachmentId: 'link-1',
        kind: 'article',
        text: 'Douyin preview with transcript',
        metadata: {
          source: 'social-link:share-preview:wechat+douyin-ssr',
          keyframes: ['data:image/jpeg;base64,/9j/4AAQ'],
        },
      }],
    }),
  );

  assert.ok(Array.isArray(out));
  assert.ok(out.some(p => p.type === 'image_url'));
  assert.ok(out.some(p => p.type === 'text' && /Douyin preview/.test(p.text)));
});

test('messageToModelContent: video attachment without keyframes still works (graceful fallback)', () => {
  const videoAttachment = {
    id: 'vid-2',
    kind: 'video',
    url: 'https://example.com/silent.mp4',
    fileName: 'silent.mp4',
    mimeType: 'video/mp4',
  };
  const out = messageToModelContent(
    msg('user', 'transcribe this', {
      attachments: [videoAttachment],
      extractedMedia: [{
        attachmentId: 'vid-2',
        kind: 'transcript',
        text: 'just the transcript',
        metadata: { source: 'video-audio-transcript' },  // no keyframes
      }],
    }),
  );
  assert.ok(Array.isArray(out));
  assert.ok(!out.some(p => p.type === 'image_url'), 'no image_url when keyframes absent');
  assert.ok(out.some(p => p.type === 'video_attachment'));
});

test('messageToModelContent: attachments only (no recognised kind) falls back to text', () => {
  const out = messageToModelContent({
    role: 'user',
    blocks: [{ kind: 'text', text: 'hi' }],
    attachments: [{ kind: 'other', url: 'file:///tmp/x' }],
  });
  // Note: non-image attachments DO become a text entry in the structured
  // array (via summarizeAttachmentsForPrompt). So the content is either the
  // bare string (pure text) or a single text part. Either way, no image_url
  // / audio_attachment entries for unrecognised kinds.
  if (Array.isArray(out)) {
    assert.ok(!out.some(p => p.type === 'image_url' || p.type === 'audio_attachment'));
  } else {
    assert.equal(typeof out, 'string');
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// buildModelMessagesFromChat (integration of the pieces above)
// ═══════════════════════════════════════════════════════════════════════════

test('buildModelMessagesFromChat: empty chat → empty array', () => {
  assert.deepEqual(buildModelMessagesFromChat({}), []);
});

test('buildModelMessagesFromChat: compactBoundaryMessageId drops history before the boundary', () => {
  const m1 = msg('user', 'old 1');
  const m2 = msg('assistant', 'old 2');
  const m3 = msg('user', 'new 1');
  const m4 = msg('assistant', 'new 2');
  const chat = {
    messages: [m1, m2, m3, m4],
    compactBoundaryMessageId: m2.id,
  };
  const out = buildModelMessagesFromChat(chat);
  // After m2 → only m3 and m4 survive.
  assert.equal(out.length, 2);
  assert.equal(out[0].content, 'new 1');
  assert.equal(out[1].content, 'new 2');
});

test('buildModelMessagesFromChat: historical image is stripped, latest image is kept', () => {
  const chat = {
    messages: [
      msg('user', 'look at this', { attachments: [imageAttachment] }),
      msg('assistant', 'ok'),
      msg('user', 'another image', { attachments: [imageAttachment] }),
    ],
  };
  const out = buildModelMessagesFromChat(chat);
  // Turn 0 (historical user image) should have been stripped.
  const turn0 = out[0].content;
  // If attachments were stripped, content becomes bare string (or an array
  // with no image_url). Either way no image_url:
  const turn0HasImage = Array.isArray(turn0)
    ? turn0.some(p => p.type === 'image_url')
    : false;
  assert.equal(turn0HasImage, false);
  // Latest user turn must keep the image.
  const turn2 = out[2].content;
  assert.ok(Array.isArray(turn2) && turn2.some(p => p.type === 'image_url'));
});

test('buildModelMessagesFromChat: media further back than four messages is not taken for what the message means', () => {
  const later = [msg('user', 'Look at this', { attachments: [imageAttachment] }), msg('assistant', 'A cat.'), msg('user', 'ok'), msg('assistant', 'ok'), msg('user', 'ok'), msg('assistant', 'ok'), msg('user', '放大看一下')];
  for (const refersToPrevious of [true, false, null]) assert.doesNotMatch(JSON.stringify(buildModelMessagesFromChat({ messages: later }, { refersToPrevious })), /image_url/);
});

test('buildModelMessagesFromChat: provider failure replies are not sent back to the model', () => {
  const failure = msg(
    'assistant',
    'Melo could not complete the model request right now. Details: Codex OAuth request failed.',
  );
  const chat = {
    messages: [
      msg('user', 'Read this link'),
      failure,
      msg('user', 'Try again'),
    ],
  };

  assert.equal(isProviderFailureAssistantMessage(failure), true);

  const out = buildModelMessagesFromChat(chat);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map(message => message.role), ['user', 'user']);
  assert.equal(out.some(message => String(message.content).includes('Codex OAuth request failed')), false);
});

test('buildModelMessagesFromChat: ordinary assistant explanations about cookies are NOT filtered', () => {
  // Negative case for the assistant-context filter. Bare "cookie" / "cookies"
  // mentions in a normal technical answer must survive into the next prompt;
  // the filter is for social-link extractor diagnostics only.
  const cookieExplainer = msg(
    'assistant',
    'Browser cookies come in two flavors: session cookies disappear when the ' +
    'browser closes, persistent cookies have an explicit Expires/Max-Age. The ' +
    'Set-Cookie header carries them from server to client.',
  );
  const chat = {
    messages: [
      msg('user', 'how do session cookies work?'),
      cookieExplainer,
      msg('user', 'and persistent ones?'),
    ],
  };

  assert.equal(isProviderFailureAssistantMessage(cookieExplainer), false);

  const out = buildModelMessagesFromChat(chat);
  assert.equal(out.length, 3);
  const assistantContent = out.find(m => m.role === 'assistant')?.content;
  const assistantText = Array.isArray(assistantContent)
    ? assistantContent.map(p => p?.text || '').join('\n')
    : String(assistantContent || '');
  assert.match(assistantText, /Browser cookies come in two flavors/);
});

// ═══════════════════════════════════════════════════════════════════════════
// RICH_MEDIA_ATTACHMENT_KINDS sanity
// ═══════════════════════════════════════════════════════════════════════════

test('RICH_MEDIA_ATTACHMENT_KINDS covers the four carry-forward kinds', () => {
  for (const k of ['image', 'audio', 'video', 'link']) {
    assert.ok(RICH_MEDIA_ATTACHMENT_KINDS.has(k), `missing kind ${k}`);
  }
});
