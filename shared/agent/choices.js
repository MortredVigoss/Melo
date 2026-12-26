import { AGENT_LOOP_CONTRACT, fillTemplate } from './loopContract.js';
import { resolveReplyLocale } from './locale.js';
import { runtimeMessage } from './runtimeMessages.js';

// What the user can tap instead of typing, shared by all Hosts (2026-12-26).
//
// An assistant message may carry one optional field:
//   choices: { kind: 'question', question, options: [{ label, detail?, recommended? }], worked? }
//   choices: { kind: 'next', options: [{ label }] }
// The options are live only while the message is the last one of the conversation, so nothing else has to be
// stored or cleaned up. Tapping sends the label as an ordinary message of the user: an option can neither
// carry something the user does not see nor grant anything. How a question is asked: askUser.js.
const POLICY = AGENT_LOOP_CONTRACT.choices, LIMITS = POLICY.limits;

const HALF_PAIR = /[\uD800-\uDBFF]$/u;
const oneLine = value => typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
const line = (value, max) => oneLine(value).slice(0, max).replace(HALF_PAIR, '');

function optionsOf(value, question) {
  const seen = new Set(), rows = [];
  for (const row of Array.isArray(value) ? value : []) {
    const label = line(row?.label, question ? LIMITS.labelChars : LIMITS.suggestionChars), detail = question ? line(row?.detail, LIMITS.detailChars) : '';
    if (!label || seen.has(label)) continue;
    seen.add(label);
    rows.push({ label, ...(detail && detail !== label ? { detail } : {}), ...(question && row.recommended === true ? { recommended: true } : {}) });
  }
  // One recommendation at most. The order stays: the text above may number its plans, and the user may say "the third".
  const best = rows.find(row => row.recommended);
  return rows.slice(0, question ? LIMITS.maxOptions : LIMITS.suggestions).map(row => row === best ? row : (({ recommended, ...rest }) => rest)(row));
}

/** The field as it may be stored and shown, or null. Everything that comes from a model, a file or another device passes here. */
export function normalizeChoices(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.kind === 'next') {
    const options = optionsOf(value.options, false);
    return options.length ? { kind: 'next', options } : null;
  }
  if (value.kind !== 'question') return null;
  const question = line(value.question, LIMITS.questionChars), options = optionsOf(value.options, true);
  return question && options.length >= LIMITS.minOptions ? { kind: 'question', question, options, ...(value.worked === true ? { worked: true } : {}) } : null;
}

/** The field to copy along with a message: `{ choices }` or `{}`. */
export function choicesField(message) {
  const choices = message?.role === 'assistant' ? normalizeChoices(message.choices) : null;
  return choices ? { choices } : {};
}

/** The question an assistant message ends with, or null. */
export const questionOf = message => message?.role === 'assistant' && message.choices?.kind === 'question' ? normalizeChoices(message.choices) : null;

/** The question that the message at `index` follows directly. The message need not answer it. */
export const questionBefore = (messages, index) => questionOf((messages || [])[index - 1]);

// The numbers are for whoever reads: the pages show none, but a user may well answer with the place of an answer.
const numbered = options => options.map((row, index) => `${index + 1}. ${row.label}`);

/** The option the user's message is, word for word, or null. Anything else, "3" as well, is read by the model. */
export function pickedOption(choices, text) {
  const question = choices?.kind === 'question' ? normalizeChoices(choices) : null, said = oneLine(text);
  if (!question || !said) return null;
  return question.options.find(row => row.label === said) || null;
}

/** The draft with an answer in front, for the user to add their conditions: "Sunday + ...". It takes the place of another one. */
export function draftWithOption(draft, option, options) {
  const taken = options.map(row => `${row.label} + `).find(start => draft.startsWith(start)) || '';
  return `${option.label} + ${draft.slice(taken.length)}`;
}

/** An assistant message as the model reads it: with the answers that were offered under its question. */
export function messageForModel(content, choices) {
  const question = choices?.kind === 'question' ? normalizeChoices(choices) : null;
  return question ? [content, fillTemplate(POLICY.offeredTemplate, { options: numbered(question.options).join(' | ') })].filter(Boolean).join('\n') : content;
}

/** A question where no button can be shown: a numbered list for a chat app, one sentence for a voice. */
export function choicesAsText(content, choices, { spoken = false } = {}) {
  const question = choices?.kind === 'question' ? normalizeChoices(choices) : null;
  if (!question) return content;
  const locale = resolveReplyLocale({ text: question.question });
  if (spoken) return [content, runtimeMessage('choicesSpoken', locale, { options: question.options.map(row => row.label).join(runtimeMessage('choicesSeparator', locale)) })].join('\n');
  return [content, numbered(question.options).map((row, index) => question.options[index].detail ? `${row} — ${question.options[index].detail}` : row).join('\n'), runtimeMessage('choicesNumbered', locale)].join('\n\n');
}

/** What the reader of a message is told about the question it follows (interpretation/request.js). */
export const questionForReading = choices => choices ? { asked: choices.question, offered: numbered(choices.options) } : null;
