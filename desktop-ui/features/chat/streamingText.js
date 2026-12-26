// What the streaming bubble shows of the text received so far. Directives
// meant for the host never reach the screen: tool-call blocks, the viz
// trailer, and the markers the model puts on lines of their own at the end
// (`[UNCERTAIN: …]`, `[DONE: …]`, `[HIGH RISK: …]`, shared/protocol/agent-loop.json `uncertainty.marker`).
// The finished reply never contains a marker, but while the reply streamed
// it stayed on screen until the final text replaced the bubble (agent audit
// 2026-11-10). One function for the first paint and the in-place update, so
// the two can never strip differently.
import { inlineSpans, parseReplyDocument } from '../../../shared/replyDocument.js';
import { MARKER_STARTS, readUrgentMarker, settleOpenClaim } from '../../../shared/agent/openClaim.js';

export function streamingDisplayText(text) {
  let shown = String(text || '')
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '')
    .replace(/<tool_call>[\s\S]*$/, '')
    .replace(/<viz-spec>[\s\S]*?<\/viz-spec>/gi, '')
    .replace(/<viz-spec>[\s\S]*$/i, '')
    .trim();
  // An opening directive can arrive across several chunks. Never publish a fragment that the next chunk hides.
  const tail = shown.slice(shown.lastIndexOf('<')).toLowerCase();
  if (tail.startsWith('<') && ['<tool_call>', '<viz-spec>'].some(tag => tag.startsWith(tail))) {
    shown = shown.slice(0, shown.length - tail.length).trimEnd();
  }
  // `[URGENT]` opens an answer that cannot wait; while its first characters arrive nothing is shown.
  const opening = readUrgentMarker(shown);
  if (opening.pending && shown) return '';
  shown = settleOpenClaim(opening.text).text.trimEnd();
  // A marker while it is still being written: a last line that begins one and is not closed yet.
  const lastLine = shown.slice(shown.lastIndexOf('\n') + 1), upper = lastLine.toUpperCase();
  if (upper.startsWith('[') && MARKER_STARTS.some(start => start.startsWith(upper) || upper.startsWith(start) && !lastLine.includes(']'))) {
    shown = shown.slice(0, shown.length - lastLine.length).trimEnd();
  }
  return shown;
}

/**
 * The same text with the marks still open on its last line completed: bold,
 * inline code and headings look finished while they are being written, and
 * their characters never show up first to disappear a moment later. Only for
 * the bubble that is streaming.
 */
export function settleOpenMarks(text) {
  const start = text.lastIndexOf('\n') + 1, line = text.slice(start);
  if (!/[*`]|^\s*#{1,6}$/.test(line) || parseReplyDocument(text).at(-1)?.type === 'code') return text;
  if (/^\s*#{1,6}$/.test(line)) return text.slice(0, start);
  // Code that is still open keeps its own characters, asterisks included.
  const last = inlineSpans(line).at(-1), ticks = last?.code ? null : /`+(?=[^`]*$)/.exec(last?.text || '');
  const code = ticks ? last.text.slice(ticks.index) : '', before = line.slice(0, line.length - code.length);
  const body = code ? before : before.replace(/\*+$/, ''), tail = before.length - body.length;
  const prose = inlineSpans(body).map(span => span.code ? '`' : span.text).join('');
  let bold = '';
  for (const [run, next] of prose.matchAll(/(?<!\*)\*{2,3}(?!\*)(\s)?/g)) bold = bold || next ? '' : run.trim();
  const closed = code.length > (ticks?.[0].length || 0) ? code + ticks[0] : '';
  if (bold) return text.slice(0, start) + body + closed + bold;
  // Asterisks at the end that close nothing are the first half of an opening mark or of a list item.
  const italic = tail < 2 && /(?:^|[\s（(])\*[^\s*][^*]*$/.test(prose);
  return text.slice(0, start) + body + closed + (italic ? '*' : '');
}
