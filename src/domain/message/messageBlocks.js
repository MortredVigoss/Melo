import { replyPlainText, readReplyFence } from '../../shared/replyDocument.js';
// ─── Message blocks service ──────────────────────────────────────────────────
// Pure string / regex helpers for the "message blocks" representation used by
// the conversation view and the Telegram/Discord/voice mirrors. A message
// block is either `{ type: 'text', text }` or `{ type: 'code', language, text }`.
// These helpers parse raw assistant/user content into blocks, strip or
// normalize Markdown for different channels (desktop vs remote vs Telegram),
// and serialize blocks back to a wire-ready string.
//
// This module owns:
//   - parseMessageBlocksFromContent(raw)          — code-fence → blocks
//   - normalizeMessageBlock(block)                — shape-coerce one block
//   - normalizeMessageBlocks(blocks, fallback)    — list form; rebuilds from
//                                                   fallback if blocks empty
//   - aggressivelyStripMarkdownForPlainText(v)    — strong strip; remote/TTS
//   - stripMarkdownLinksForPlainText(v)           — links → "text url"
//   - stripAllMarkdownForTelegram(v)              — Telegram-specific strip
//   - normalizeConversationTextBlockForStorage    — strong strip for remote
//                                                   channels only
//   - serializeMessageBlocks(blocks)              — blocks → raw markdown
//   - normalizeAssistantReplyForConversation      — parse+normalize+serialize
//   - normalizePreviewPlainText(v)                — one-line preview
//   - visibleTextFromBlocks(blocks, fallback)     — plain text for search/TTS
//   - messageVisibleText(message)                 — convenience: visible text
//                                                   of a message record
//
// Extracted from desktopStore.js in the Phase 9d refactor (see
// _refactor-backup/REFACTOR_PLAN.md). Pure module — no external dependencies
// at all; every helper takes a string/array and returns a string/array.

export function parseMessageBlocksFromContent(content = '') {
  const raw = String(content || '');
  if (!raw.trim()) {
    return [];
  }

  const blocks = [];
  // Split only on LF: the CR, context whitespace and final newline in a
  // patch are file content, even when the surrounding prose is normalized.
  const lines = raw.split('\n');
  let first = 0;
  const prose = end => {
    const text = lines.slice(first, end).join('\n').trim();
    if (text) blocks.push({type:'text', text});
  };
  for (let i = 0; i < lines.length; i++) {
    const fence = readReplyFence(lines, i);
    if (!fence) continue;
    if (fence.end === lines.length) break;
    prose(i);
    const body = lines.slice(i + 1, fence.end).join('\n');
    if (body.trim()) blocks.push({
      type:'code', language:fence.language || 'text',
      text:fence.patch ? body + '\n' : body.trimEnd(),
    });
    i = fence.end;
    first = i + 1;
  }
  prose(lines.length);

  if (!blocks.length && raw.trim()) {
    blocks.push({
      type: 'text',
      text: raw.trim(),
    });
  }

  return blocks;
}

export function normalizeMessageBlock(block) {
  const type = block?.type === 'code' ? 'code' : 'text';
  const text = typeof block?.text === 'string' ? block.text : '';
  if (!text.trim()) {
    return null;
  }

  return {
    type,
    language:
      type === 'code'
        ? String(block?.language || 'text').trim() || 'text'
        : '',
    text,
  };
}

export function normalizeMessageBlocks(blocks, fallbackContent = '') {
  const sourceBlocks =
    Array.isArray(blocks) && blocks.length
      ? blocks
      : parseMessageBlocksFromContent(fallbackContent);

  return sourceBlocks
    .map(normalizeMessageBlock)
    .filter(Boolean);
}

export function aggressivelyStripMarkdownForPlainText(value = '') {
  let text = String(value || '').replace(/\r\n/g, '\n');

  text = text
    .split('\n')
    .map(line => {
      let normalizedLine = line;
      normalizedLine = normalizedLine.replace(/^\s{0,3}#{1,6}\s*/, '');
      normalizedLine = normalizedLine.replace(/^\s*>+\s?/, '');
      normalizedLine = normalizedLine.replace(/^\s*[-*+]\s+/, '');
      normalizedLine = normalizedLine.replace(/^\s*\d+[.)]\s+/, '');
      if (/^\s*[-*_]{3,}\s*$/.test(normalizedLine)) {
        normalizedLine = '';
      }
      return normalizedLine;
    })
    .join('\n');

  text = text
    .replace(/\*\*\*([^\n*]+?)\*\*\*/g, '$1')
    .replace(/___([^\n_]+?)___/g, '$1')
    .replace(/\*\*([^\n*]+?)\*\*/g, '$1')
    .replace(/__([^\n_]+?)__/g, '$1')
    .replace(/~~([^\n~]+?)~~/g, '$1')
    .replace(/(?<!\*)\*(?!\s)([^\n*]+?)(?<!\s)\*(?!\*)/g, '$1')
    .replace(/(?<!_)_(?!\s)([^\n_]+?)(?<!\s)_(?!_)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*{2,}/g, '')
    .replace(/(^|\s)#+(?=\s|$)/g, '$1')
    .replace(/[*_#~]+\s*$/gm, '');

  return text
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

export function stripMarkdownLinksForPlainText(value = '') {
  return String(value || '')
    .replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, '$1 $2')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 $2');
}

export function stripAllMarkdownForTelegram(value = '') {
  return stripMarkdownLinksForPlainText(String(value || ''))
    .replace(/```[\w.+-]*\n?/g, '')
    .replace(/```/g, '')
    .replace(/\*\*\*([\s\S]+?)\*\*\*/g, '$1')
    .replace(/___([\s\S]+?)___/g, '$1')
    .replace(/\*\*([\s\S]+?)\*\*/g, '$1')
    .replace(/__([\s\S]+?)__/g, '$1')
    .replace(/~~([\s\S]+?)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

export function normalizeConversationTextBlockForStorage(value = '', { channelKind = 'desktop' } = {}) {
  // Preserve structure and code literals for the reading renderer; plain-text channels keep their own projection.
  if (channelKind !== 'remote') return String(value || '').replace(/\r\n/g, '\n').trim();
  return aggressivelyStripMarkdownForPlainText(value)
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function serializeMessageBlocks(blocks = []) {
  return blocks
    .map(block => {
      if (block.type === 'code') {
        // Re-encoding an ordinary Markdown example must also protect any
        // nested fences from becoming standalone patches on the next read.
        const marker = '`'.repeat((block.text.match(/`{3,}/g) || []).reduce((n, run) => Math.max(n, run.length + 1), 3));
        const separator = block.text.endsWith('\n') ? '' : '\n';
        return marker + (block.language || '') + '\n' + block.text + separator + marker;
      }

      return block.text;
    })
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

export function normalizeAssistantReplyForConversation(reply = '', { channelKind = 'desktop' } = {}) {
  const normalizedBlocks = normalizeMessageBlocks([], reply)
    .map(block => {
      if (block.type === 'code') {
        return block;
      }

      return {
        ...block,
        text: normalizeConversationTextBlockForStorage(block.text, { channelKind }),
      };
    })
    .filter(block => block?.text?.trim());

  if (!normalizedBlocks.length) {
    return {
      content: '',
      blocks: [],
    };
  }

  return {
    content: serializeMessageBlocks(normalizedBlocks),
    blocks: normalizedBlocks,
  };
}

export function normalizePreviewPlainText(value = '') {
  return replyPlainText(value)
    .replace(/\[(.*?)\]\((https?:\/\/[^\s)]+)\)/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

export function visibleTextFromBlocks(blocks = [], fallbackContent = '') {
  return normalizeMessageBlocks(blocks, fallbackContent)
    .map(block => {
      if (block.type === 'code') {
        return `${block.language ? `${block.language}\n` : ''}${block.text}`;
      }

      return aggressivelyStripMarkdownForPlainText(block.text);
    })
    .filter(Boolean)
    .join('\n');
}

export function messageVisibleText(message) {
  return visibleTextFromBlocks(message?.blocks || [], message?.content || '');
}
