import { estimateTextTokens } from './tokenEstimate.js';

// One page window costs about the same number of tokens whatever the script.
// The limit is in characters, and 20 000 characters of Latin text are about
// 5 000 tokens while 20 000 CJK characters are about 20 000: with the whole
// window shown to the model (2026-11-10 latency audit L2) a few Chinese pages
// would use up a member's input share. The window is shortened in proportion,
// and the continuation offset it reports is where the shortened window ends.
export const PAGE_WINDOW_TOKENS = 7000;
// The longest window in characters (the desktop default for fetch_url, and what the
// phone reader and the completion evidence rows use).
export const PAGE_WINDOW_CHARS = 20000;
export function windowChars(content, offset, maxChars, maxTokens = PAGE_WINDOW_TOKENS) {
  const start = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  const slice = String(content).slice(start, start + maxChars);
  const tokens = estimateTextTokens(slice);
  if (tokens <= maxTokens || !slice.length) return maxChars;
  return Math.max(1000, Math.min(maxChars, Math.floor(slice.length * maxTokens / tokens)));
}

// Every place where a page has the words, with the text around it, within one window. Whoever looks for one
// thing in a long page gets it in one read, instead of guessing offsets (2026-12-26: four reads of one manual).
export function pagePassages(content, find, maxChars = PAGE_WINDOW_CHARS) {
  const text = String(content), words = String(find || '').trim().split(/\s+/u).filter(Boolean);
  if (!words.length) return null;
  const whole = index => { const code = text.charCodeAt(index - 1); return code >= 0xd800 && code <= 0xdbff ? index - 1 : index; };
  const spans = []; let found = 0;
  for (const match of text.matchAll(new RegExp(words.map(word => word.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&')).join('\\s+'), 'giu'))) {
    const start = whole(Math.max(0, match.index - 300)), end = whole(Math.min(text.length, match.index + match[0].length + 900)), last = spans.at(-1);
    found += 1;
    if (last && start <= last.end) last.end = end; else spans.push({ start, end });
  }
  const name = `"${words.join(' ')}"`, size = `${text.length} characters`;
  if (!found) return { found, note: `${name} does not appear in the text of this page (${size}).` };
  const parts = []; let room = windowChars(spans.map(span => text.slice(span.start, span.end)).join(''), 0, maxChars);
  while (spans.length && (room >= spans[0].end - spans[0].start || !parts.length)) {
    const { start, end } = spans.shift(), body = text.slice(start, whole(Math.min(end, start + room)));
    parts.push(`[from character ${start}]\n${body}`); room -= body.length;
  }
  const rest = spans.length ? `\n\n[It also appears from characters ${spans.slice(0, 20).map(span => span.start).join(', ')}.]` : '';
  return { found, text: `[${name} appears ${found} times on this page (${size}). The text around each place:]\n\n${parts.join('\n\n')}${rest}` };
}
