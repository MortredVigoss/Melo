import { AGENT_LOOP_CONTRACT } from './loopContract.js';

// Keep UTF-16 offsets so callers can still recover an argument from the
// original user message. Markdown examples and book-title brackets are data.
const QUOTED = new RegExp(AGENT_LOOP_CONTRACT.intent.patterns.quotedText.source +
  '|『[^』\\n]*』|《[^》\\n]*》|^[ \\t]{0,3}>[^\\n]*', 'gmu');
const blank = value => ' '.repeat(value.length);

export function maskQuotations(value = '', replace = blank) {
  return String(value).replace(QUOTED, replace);
}
