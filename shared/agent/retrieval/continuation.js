import { readFlag } from '../interpretation/reading.js';
import { pickedOption, questionBefore } from '../choices.js';

/**
 * The earlier task this message resumes ("go on", "try again"), or null. Only a
 * reading of the message can tell. Without one the answering model sees the
 * conversation and picks the task up itself.
 *
 * The latest concrete request of the user is the task; assistant statements
 * never are. A host saves `metadata.resumesTask` with a message that only
 * resumed the one before it, so several retries in a row still find it. An answer the user tapped under a
 * question goes on with the task the question was asked for; that follows from where the message stands.
 */
export function continuedRequest(text, messages = [], interpretation = null) {
  // Members of a turn carry its reading along but work on other words.
  if (interpretation?.text !== undefined && interpretation.text !== text) return null;
  const rows = messages.slice(), last = rows.at(-1);
  if (last?.role === 'user' && last.content === text) rows.pop();
  const tapped = (content, index) => Boolean(pickedOption(questionBefore(rows, index), content));
  if (!tapped(text, rows.length) && readFlag(interpretation, 'continuation', 'continuesPrevious') !== true) return null;
  const previous = rows.map((message, index) => ({ message, index })).filter(({ message }) => message?.role === 'user' && typeof message.content === 'string');
  const chain = [text];
  for (const { message: { content, metadata }, index } of previous.slice(-8).reverse()) {
    chain.unshift(content);
    if (metadata?.resumesTask === true || tapped(content, index)) continue;
    const task = chain.join('\n');
    return task.length <= 12_000 ? { task } : null;
  }
  return null;
}

/** This message with the one the user sent before it, for looking things up only: it says nothing about what is asked. */
export function withEarlierRequest(text, messages = []) {
  const earlier = messages.filter(message => message?.role === 'user' && typeof message.content === 'string').map(message => message.content);
  if (earlier.at(-1) === text) earlier.pop();
  return [earlier.at(-1), text].filter(Boolean).join('\n');
}
