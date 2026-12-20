import { AGENT_LOOP_CONTRACT } from './loopContract.js';

// Keep UTF-16 offsets so callers can still recover an argument from the
// original user message. Markdown examples and book-title brackets are data.
const QUOTED = new RegExp(AGENT_LOOP_CONTRACT.intent.patterns.quotedText.source +
  '|『[^』\\n]*』|《[^》\\n]*》|^[ \\t]{0,3}>[^\\n]*', 'gmu');
const blank = value => ' '.repeat(value.length);

export function maskQuotations(value = '', replace = blank) {
  return String(value).replace(QUOTED, replace);
}

// Consumers see one negative operator. Only use this for interpretation:
// neither the provider's copy nor quoted operands may be rewritten.
const PROHIBITION = /不要|不用|不必|无需|禁止|不需要|严禁|切勿|不得(?!不)|不允许|不准|不可以|不许|请勿|不同意|不希望|不想|不(?=操作手机|使用浏览器|开启导航)|(?<!能)不能(?!不)|(?<![分识区特])别(?!人|的|处)|\b(?:do not|don['’]t|never|without|no need to|cannot|can['’]t)\b/giu;
const REMINDER = /(?:别|不要|切勿|请勿)忘(?:了|记)?|\b(?:do not|don['’]t|never) forget to\b/giu;
export function normalizeDenials(masked = '') {
  return masked.replace(REMINDER, '').replace(PROHIBITION, '禁止');
}

// Each coordinated term inherits the denial in its own clause. Preserve
// the intact clause for multi-word objects. Consumers retain their own
// action predicates, not separate lists of conjunctions or example verbs.
export function coordinatedActions(clause) {
  const parts = clause.split(/(?:、|以及|或者|并且|还有|或|和|与|及|并|\b(?:and|or)\b)/iu);
  return parts.length < 2 ? [clause] : [clause, ...parts.map(s=>s.trim()).filter(Boolean)];
}
