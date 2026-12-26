import { AGENT_LOOP_CONTRACT, fillTemplate } from '../loopContract.js';
import { maskQuotations } from '../quotedText.js';
import { UNSPACED_SCRIPT } from '../unspacedScripts.js';
import { extractTextUrls } from '../media/textUrls.js';
import { interpretationSchema } from './schema.js';
import { pickedOption, questionBefore, questionForReading } from '../choices.js';

const POLICY = AGENT_LOOP_CONTRACT.interpretation;
const SYSTEM_PROMPT = POLICY.instructions.join('\n') + '\nSchema:\n' + JSON.stringify(interpretationSchema());

// Two views of the same words. The visible text is what the model reads: it
// hides quotations that are plainly paired and keeps anything doubtful, so a
// limit is not lost. The proof text hides everything that may be quoted or
// belong to an address, and an effect has to be found there.
const PAIRED = new RegExp([
  '```[\\s\\S]*?```', '~~~[\\s\\S]*?~~~', '(?<!`)`[^`\\n]+`(?!`)', '^[ \\t]*(?:(?:[-*+]|\\d+[.)])[ \\t]*)?>[^\\n]*',
  '“[^“”]*”', '(?<!\\p{N})”[^“”]*”', '„[^„“”]*[“”]', '«[^«»]*»', '»[^»«]*«', '‹[^‹›]*›', '「[^「」]*」', '『[^『』]*』',
  '《[^《》]*》', '＂[^＂]*＂',
  // The same marks are apostrophes: they open before a letter and close after a word, on one line.
  `(?<!\\p{N}|(?!${UNSPACED_SCRIPT})\\p{L})‘(?=\\p{L})[^‘’\\n]*’(?!\\p{N}|(?!${UNSPACED_SCRIPT})\\p{L})`,
  // A straight mark opens after a boundary and closes before one, which leaves
  // measurements and apostrophes alone. Scripts written without spaces have no such boundary.
  `(?<!\\p{N}|(?!${UNSPACED_SCRIPT})\\p{L})"(?=\\S)[^"]*"(?!\\p{N}|(?!${UNSPACED_SCRIPT})\\p{L})`,
  `(?<![\\p{L}\\p{N}])'(?=\\S)[^'\\n]*'(?![\\p{L}\\p{N}])`,
].join('|'), 'gmu');
// An opening mark without its closing one hides the rest.
const DOUBTFUL = /(?:```|~~~)[\s\S]*|["“”„«»‹「『〈《【＂‘][\s\S]*?(?:["“”»«›」』〉》】＂’]|(?![\s\S]))/gu;
const HIDDEN = '\u{E000}';
const ADDRESS = /^[\x21-\x7e]+/u;

function addresses(text, links) {
  return extractTextUrls(text.replaceAll(HIDDEN, ' ')).map(full => {
    // Prose in an unspaced script may follow an address directly. It is part
    // of the address only when the address was still open at that point.
    const ascii = full.match(ADDRESS)[0], shown = ascii.replace(/[.,!?;:]+$/u, '');
    const url = ascii.length < full.length && /[\w)]$/u.test(ascii) ? shown : full;
    const known = links.indexOf(url);
    return { full, shown, marker: fillTemplate(POLICY.markers.link, { number: known >= 0 ? known + 1 : links.push(url) }) };
  // Longest first, so an address that is the prefix of another stays whole.
  }).sort((a, b) => b.full.length - a.full.length);
}

function views(value, links) {
  const visible = value.replace(PAIRED, () => HIDDEN), found = addresses(visible, links);
  const show = (text, part) => found.reduce((result, row) => result.replaceAll(row[part], () => row.marker), text).replaceAll(HIDDEN, () => POLICY.markers.quotation);
  return { visible: show(visible, 'shown'), proof: show(maskQuotations(visible.replace(DOUBTFUL, () => HIDDEN), () => HIDDEN), 'full') };
}

/**
 * Keep both ends of a long message: a limit is as likely in the last sentence
 * as in the first. Runs before any other pattern, which bounds their cost. Each
 * end is read on its own, so a mark in one cannot pair with a mark in the other.
 * The cut may split a quotation, so a clipped text proves no effect.
 */
function clip(value, limit, links) {
  if (value.length <= limit) return { ...views(value, links), clipped: false };
  const head = Math.ceil(limit / 2);
  let tail = value.slice(value.length - (limit - head));
  // An odd fence closes a block that was opened in the missing part.
  for (const fence of ['```', '~~~']) if (tail.split(fence).length % 2 === 0) tail = tail.replace(fence, '');
  const ends = [value.slice(0, head), tail];
  return { visible: ends.map(text => views(text, links).visible).join('\n[…]\n'), proof: '', clipped: true };
}

const kinds = value => [...new Set((Array.isArray(value) ? value : []).filter(kind => typeof kind === 'string' && /^[a-z]{1,16}$/u.test(kind)))];

/**
 * What the interpreter reads: only words the user wrote. `messages` is the
 * conversation so far and may end with the current message. A quotation the
 * model copies back is checked against exactly this text. `question` is the one exception: what the assistant
 * asked right before, without which a short answer says nothing. It is never evidence for a limit or a request.
 */
export function interpretationInput({ text = '', messages = [], attachments = {} } = {}) {
  const current = String(text || '');
  const rows = Array.isArray(messages) ? messages.slice() : [];
  if (rows.at(-1)?.role === 'user' && rows.at(-1).content === current) rows.pop();
  const earlier = rows.filter(row => row?.role === 'user' && !row.isToolResult && typeof row.content === 'string' && row.content.trim()).map(row => row.content);
  const asked = questionBefore(rows, rows.length), question = questionForReading(asked);
  const links = [], recent = earlier.slice(-POLICY.input.previousMessages);
  const message = clip(current, POLICY.input.messageChars, links), currentLinks = links.slice(0, POLICY.input.links);
  const previous = recent.map(value => clip(value, POLICY.input.previousChars, links));
  return {
    message: message.visible,
    previous: previous.map(row => row.visible),
    attachments: { current: kinds(attachments.current), previous: kinds(attachments.previous) },
    links: currentLinks,
    ...(question ? { question } : {}),
    // One of the offered answers, word for word: then it belongs to the task the assistant asked about, for certain.
    picked: Boolean(pickedOption(asked, current)),
    proof: { message: message.proof, previous: previous.map(row => row.proof) },
    // The reader saw less than the user wrote. A missing limit then proves nothing.
    clipped: message.clipped,
    truncated: message.clipped || earlier.length > recent.length || previous.some(row => row.clipped),
  };
}

/** Pure: builds the request and does no IO. Null when the user wrote no words. */
export function interpretationRequest(turn = {}) {
  if (!String(turn.text || '').trim()) return null;
  const { previous, message, attachments, question } = interpretationInput(turn);
  return { systemPrompt: question ? SYSTEM_PROMPT + '\n' + AGENT_LOOP_CONTRACT.choices.readingInstruction : SYSTEM_PROMPT, messages: [{ role: 'user', content: JSON.stringify({ previous, ...(question ? { question } : {}), message, attachments }) }],
    maxTokens: POLICY.maxOutputTokens, timeoutMs: POLICY.timeoutMs };
}
