// The one shape of every approval card (docs/ui-design-language.md): what is about
// to happen, who asks and where, the text to decide on, then one row of answers with
// the refusal on the right. A permission that outlives this moment stands in the
// small row below, never beside the main button.
import { t, ui } from '../../i18n.js';
import { escapeHtml } from './context.js';

/** One answer. `attributes` is authored markup; ids in it are escaped by the caller. */
export const answer = (label, attributes, { primary = false } = {}) =>
  `<button type="button" class="small-button${primary ? ' is-primary' : ''}" ${attributes}>${escapeHtml(label)}</button>`;

/** `body`, `answers`, `note` and `foot` are markup; `title`, `subtitle` and `error` are text. */
export function approvalCard({ requestId, title, subtitle = '', body = '', error = '', submitting = false, answers, note = '', foot = '', shell = '', attributes = '', name = 'approval', described = false }) {
  const id = escapeHtml(requestId);
  // Keyed by request, so the next card never takes over the focus, the typed text or the scroll position of this one.
  return ui`
    <div class="tool-permission-backdrop" role="dialog" aria-modal="true" aria-labelledby="${name}-title-${id}" ${described ? `aria-describedby="${name}-body-${id}"` : ''}>
      <div class="tool-permission-shell ${shell}" data-neural-key="approval-${id}" data-scroll-key="${id}" ${attributes}>
        <div class="tool-permission-header">
          <div class="tool-permission-title" id="${name}-title-${id}">${escapeHtml(title)}</div>
          ${subtitle ? `<div class="tool-permission-subtitle">${escapeHtml(subtitle)}</div>` : ''}
        </div>
        <div class="tool-permission-body" id="${name}-body-${id}">
          ${body}
          ${error ? `<div class="file-safety-warn" role="alert">${escapeHtml(error)}</div>` : ''}
        </div>
        <fieldset class="tool-permission-footer permission-actions" ${submitting ? 'disabled aria-busy="true"' : ''}>
          <legend class="capability-sr-only">选择授权范围</legend>
          <div class="inline-actions">${answers}</div>
          ${note ? `<p class="approval-note">${note}</p>` : ''}
          ${foot ? `<div class="approval-foot">${foot}</div>` : ''}
        </fieldset>
      </div>
    </div>
  `;
}

/**
 * The whole text the user decides on, never a part of it. The box scrolls, and the
 * line above says how much there is, so nothing below its edge goes unnoticed.
 */
export function wholeText(text, scrollKey, label = '') {
  const lines = text.split('\n').length;
  const length = lines > 1 || text.length > 120
    ? `<span data-approval-length>${escapeHtml(t('共 {lines} 行、{count} 个字符。滚动方框可以看到全部内容。', { lines, count: text.length }))}</span>` : '';
  return `${label || length ? `<div class="approval-caption">${label ? `<strong>${escapeHtml(label)}</strong>` : ''}${length}</div>` : ''}<pre class="tool-permission-args" data-scroll-key="${escapeHtml(scrollKey)}" tabindex="0">${escapeHtml(text)}</pre>`;
}
