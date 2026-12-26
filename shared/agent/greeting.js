import { AGENT_LOOP_CONTRACT, contractRegExp } from './loopContract.js';

const { greeting, shortAck } = AGENT_LOOP_CONTRACT.intent.patterns;
const WHOLE_MESSAGE = [greeting, shortAck].map(entry => contractRegExp(entry));

/**
 * A conversation that opens with nothing but a greeting ("你好", "hi!") needs no recall, tools or members. The
 * whole message has to be the greeting. This saves work for it and judges nothing else: any other message,
 * and any later one, is for the model to understand.
 */
export function isStandaloneGreeting({ text = '', messages = [], compactSummary = '' } = {}) {
  const only = messages[0], said = String(text).trim();
  const opening = !messages.length || messages.length === 1 && only?.role === 'user' &&
    typeof only.content === 'string' && only.content.trim() === said && !only.attachments?.length;
  return opening && !compactSummary && WHOLE_MESSAGE.some(pattern => pattern.test(said));
}
