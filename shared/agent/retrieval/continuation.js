import { readFlag } from '../interpretation/reading.js';
import { cancelsTask, instructionOf } from './cancellation.js';

// Continue only an explicit retry/resume phrase. The latest concrete user
// request is the authority; assistant statements cannot grant tools. Preserve
// restrictions from intermediate retries and stop at topic/cancellation changes.
const CONTINUATION = /^(?:(?:请|帮我|麻烦你?|你|那就|现在|再次|please\b)\s*)*(?:重试(?:一次|一下)?|再试(?:一[次下]|试)?|重新(?:尝试|执行|试试|试)(?:一次|一下)?|继续(?:执行|刚才的任务)?|try again|retry|continue|go ahead)(?=[\s，,。.!！？?；;:]|$)/iu;

// A host may start a check with the original retry, or with the complete
// transcript already saved by the planner. Only match that transcript to
// the actual latest user turn. Never guess a retry from an embedded newline.
export function continuedRequest(text, messages = [], interpretation = null) {
  // A reading that did not arrive may not name its message. It resumes nothing: the answering model sees the conversation.
  const own = interpretation?.text === text || interpretation?.ok !== true && interpretation?.text === undefined;
  const resumes = own ? readFlag(interpretation, 'continuation', 'continuesPrevious') : null;
  if (resumes !== null) return resumes ? resolveRetry(text, messages, true) : null;
  if (CONTINUATION.test(instructionOf(text))) return resolveRetry(text, messages);
  if (!text?.includes('\n')) return null;
  const latest = messages.slice().reverse().find(row => row?.role === 'user')?.content;
  if (typeof latest !== 'string' || latest === text || !text.endsWith('\n' + latest)) return null;
  const resolved = resolveRetry(latest, messages);
  return resolved?.task === text ? resolved : null;
}

// `known`: the interpretation of the turn already told that it resumes the task before it.
function resolveRetry(text, messages, known = false) {
  if (!known && !CONTINUATION.test(instructionOf(text))) return null;
  const previous = messages.map((message, index) => ({ message, index })).filter(({ message }) => message?.role === 'user' && typeof message.content === 'string');
  if (previous.at(-1)?.message.content === text) previous.pop();
  const chain = [text];
  for (const { message: { content: prior, metadata }, index } of previous.slice(-8).reverse()) {
    const priorInstruction = instructionOf(prior);
    if (cancelsTask(prior)) return null;
    // A host saves with a message that it only resumed the one before it.
    if (!CONTINUATION.test(priorInstruction) && metadata?.resumesTask !== true) {
      // Pure retries do not change the task or turn a reference into a
      // multi-step instruction. Retain every qualified retry verbatim so
      // restrictions, new operands and quoted text survive policy checks.
      const qualified = chain.filter(raw => raw.trim().replace(CONTINUATION, '').replace(/[\s，,。.!！？?；;:]/gu, ''));
      const task = [prior, ...chain].join('\n');
      const instruction = [prior, ...qualified].join('\n');
      return task.length <= 12_000 ? { task, instruction, messages: messages.slice(0, index) } : null;
    }
    chain.unshift(prior);
  }
  return null;
}
