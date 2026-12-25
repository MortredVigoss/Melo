export { parseReplyDocument, tableCells, readableInline, replyPlainText } from '../shared/replyDocument.js';
import { t } from './i18n.js';
import { parseReplyDocument, readableInline, emphasisSpans, STRONG_START, STRONG_END } from '../shared/replyDocument.js';
export function renderReplyDocument(value, inline, escape) {
  // Text is escaped first. The only tags added afterwards are the two for bold.
  const render=text=>emphasisSpans(text).map(span=>span.code?`<code>${escape(span.text)}</code>`:inline(span.text)).join('').replaceAll(STRONG_START,'<strong>').replaceAll(STRONG_END,'</strong>');
  return parseReplyDocument(value).map(b=>{
    if(b.type==='table') { const [head,...rows]=b.rows; return `<div class="reply-table-scroll"><table class="reply-table"><thead><tr>${head.map(v=>`<th>${render(v)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${Array.from({length:Math.max(head.length,row.length)},(_,i)=>`<td data-label="${escape(readableInline(head[i]||''))}">${render(row[i]||'—')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`; }
    if(b.type==='code') return `<div class="message-code-block" data-copyable-surface data-copy-text="${escape(b.text)}"><div class="message-code-label">${escape(b.language||t('代码'))}</div><pre><code>${escape(b.text)}</code></pre></div>`;
    // The conversation title is the page's h1, so a reply starts at h2.
    if(b.type==='heading') { const tag=`h${Math.min(Math.max(b.level,2),4)}`; return `<${tag} class="reply-heading">${render(b.text)}</${tag}>`; }
    if(b.type==='list') return `<div class="reply-list-item" data-list-indent="${Math.max(0,Math.min(Math.floor(b.indent),24))}"><span>${escape(b.checked == null ? b.marker : b.checked ? '☑' : '☐')}</span><p>${render(b.text)}</p></div>`;
    if(b.type==='quote') return `<blockquote>${render(b.text)}</blockquote>`;
    return `<p>${render(b.text)}</p>`;
  }).join('');
}
