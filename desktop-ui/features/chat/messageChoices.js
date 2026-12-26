// What the user can tap below the last answer (shared/agent/choices.js): the answers to a question Melo asked, or
// messages they may want to send next. Tapping sends the label as an ordinary message. They belong to the last
// message only; once something follows it they are gone, and nothing has to be cleaned up.
import { normalizeChoices } from '../../../shared/agent/choices.js';
import { t, ui } from '../../i18n.js';
import { isToolTraceMessage } from './messageToolTrace.js';

/** `{ messageId, choices }` of the conversation as it stands, or null. */
export function openChoices(chat, { suggestNext = true } = {}) {
  const last = chat?.messages?.findLast(message => !isToolTraceMessage(message));
  const choices = last?.role === 'assistant' && !last.pending ? normalizeChoices(last.choices) : null;
  return choices && (choices.kind === 'question' || suggestNext) ? { messageId: last.id, choices } : null;
}

export function renderChoices(open, escape) {
  if (!open) return '';
  const { messageId, choices: { kind, question, options } } = open, asks = kind === 'question';
  return ui`<div class="message-choices is-${kind}" role="group" aria-label="${escape(asks ? question : t('接下来可以说'))}" data-neural-key="choices-${escape(messageId)}">
    ${options.map((option, index) => ui`<button type="button" class="message-choice" data-action="send-choice" data-message-id="${escape(messageId)}" data-choice="${index}">
      <span>${escape(option.label)}${option.recommended ? ui` <em>${escape(t('推荐'))}</em>` : ''}</span>${option.detail ? ui`<small>${escape(option.detail)}</small>` : ''}
    </button>`).join('')}
    ${asks ? ui`<p>${escape(t('也可以直接打字回答'))}</p>` : ''}
  </div>`;
}
