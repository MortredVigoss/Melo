import test from 'node:test';
import assert from 'node:assert/strict';
import { buildModelMessagesFromChat } from './desktopStore.js';

const IMAGE = { kind: 'image', url: 'data:image/png;base64,AAAA', title: 'shot.png', fileName: 'shot.png' };
const AUDIO = { kind: 'audio', url: 'data:audio/mpeg;base64,QUJD', title: 'voice.mp3', mimeType: 'audio/mpeg', fileName: 'voice.mp3' };
const ARTICLE = { attachments: [{ kind: 'link', url: 'https://example.com/article', title: 'example.com/article' }],
  extractedMedia: [{ kind: 'article', text: 'This article is about migration planning.', metadata: { title: 'Migration planning', url: 'https://example.com/article' } }] };
/** What the model gets for a message that follows one with media. */
const followUp = (media, options, content = '里面有什么') => buildModelMessagesFromChat({ messages: [
  { role: 'user', content: 'first', ...media }, { role: 'assistant', content: 'seen' }, { role: 'user', content, attachments: [] },
] }, options).map(row => row.content);
const holds = (content, type) => Array.isArray(content) && content.some(part => part.type === type);

test('a message that a reading ties to earlier media gets that media; one that it does not gets none', () => {
  for (const [media, type] of [[{ attachments: [IMAGE] }, 'image_url'], [{ attachments: [AUDIO] }, 'audio_attachment']]) {
    const [before, , latest] = followUp(media, { refersToPrevious: true });
    assert.deepEqual([holds(before, type), holds(latest, type)], [false, true]);
    assert.ok(!followUp(media, { refersToPrevious: false }).some(row => holds(row, type)));
  }
  const text = options => followUp(ARTICLE, options).map(row => JSON.stringify(row).includes('migration planning.'));
  assert.deepEqual(text({ refersToPrevious: true }), [false, false, true]);
  assert.deepEqual(text({ refersToPrevious: false }), [false, false, false]);
});

test('without a reading the exchange just before stays as it was, whatever the words are, and the model sees what they mean', () => {
  for (const content of ['里面有什么', '顺便帮我写个 Python 函数', 'und jetzt?']) {
    const [before, , latest] = followUp({ attachments: [IMAGE] }, {}, content);
    assert.deepEqual([holds(before, 'image_url'), latest], [true, content]);
  }
  // A connection that takes no pictures keeps the words only: the name of the picture and what a tool read from it.
  const [before] = followUp({ ...ARTICLE, attachments: [IMAGE, ...ARTICLE.attachments] }, { seesPictures: false });
  assert.equal(holds(before, 'image_url'), false);
  for (const said of [/migration planning\./, /not shown again: image \\"shot\.png/]) assert.match(JSON.stringify(before), said);
});

test('older media is named instead of being sent again, and new media replaces it', () => {
  const rows = buildModelMessagesFromChat({ messages: [
    { role: 'user', content: 'old', attachments: [IMAGE] }, { role: 'assistant', content: 'seen' },
    { role: 'user', content: 'between' }, { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'new', attachments: [{ ...IMAGE, url: 'data:image/png;base64,BBBB', fileName: 'new.png' }] },
  ] }).map(row => row.content);
  assert.equal(rows[0], 'old\n[Supplied with this message, not shown again: image "shot.png"]');
  assert.match(JSON.stringify(rows.at(-1)), /BBBB/); assert.doesNotMatch(JSON.stringify(rows), /AAAA/);
});

// The window is now token-budget bounded (see buildRecentWindow in
// src/memory/contextCompact.js). Short chats are sent in full; only long
// chats get trimmed at the token boundary.

test('buildModelMessagesFromChat keeps the full short history when it fits the token budget', () => {
  const messages = Array.from({ length: 20 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `message-${index}`,
    attachments: [],
  }));

  const modelMessages = buildModelMessagesFromChat({ messages });

  // 20 tiny messages easily fit under CONTEXT_WINDOW_TOKENS, so nothing is
  // dropped. The newest message must always survive and sit at the tail.
  assert.equal(modelMessages.length, 20);
  assert.match(String(modelMessages[0]?.content || ''), /message-0/);
  assert.match(String(modelMessages[modelMessages.length - 1]?.content || ''), /message-19/);
});

test('buildModelMessagesFromChat trims the window when history exceeds the token budget', () => {
  // Each message is ~20k chars ≈ 5k tokens. With CONTEXT_WINDOW_TOKENS=60k
  // (raw budget ~45k after the 3/4 conversion in buildRecentWindow), only a
  // tail of these fits. The exact count depends on the budget; the test
  // asserts the semantically important invariants rather than a magic number.
  const chunk = 'x'.repeat(20_000);
  const messages = Array.from({ length: 20 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `message-${index}-${chunk}`,
    attachments: [],
  }));

  const modelMessages = buildModelMessagesFromChat({ messages });

  // 1. Trimming actually happened (otherwise this test is vacuous).
  assert.ok(
    modelMessages.length < messages.length,
    `expected trimming, got ${modelMessages.length}/${messages.length}`,
  );
  // 2. The minimum guaranteed tail is always preserved.
  assert.ok(modelMessages.length >= 6, 'at least COMPACT_KEEP_RECENT_MIN kept');
  // 3. Trimming drops from the head, not the tail — newest survives.
  assert.match(String(modelMessages[modelMessages.length - 1]?.content || ''), /message-19/);
  // 4. The first kept message is contiguous with the tail — indices form a
  //    suffix of the original array.
  const firstKeptIndex = 20 - modelMessages.length;
  assert.match(
    String(modelMessages[0]?.content || ''),
    new RegExp(`message-${firstKeptIndex}-`),
  );
});
