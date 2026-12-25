import { AGENT_LOOP_CONTRACT, contractRegExp } from './loopContract.js';
import { segmentConversationTopics } from '../../src/shared/conversationTopics.js';

// How serious a wrong answer would be. A message is judged by its own words.
// Within one topic the risk only rises: what an earlier message showed, or what
// came out while it was being worked on, holds until the conversation moves to
// another topic. A topic is what the hosts already divide a conversation into,
// so the user sees the same border. Risk never grants or skips a permission.

const HIGH_STAKES_PATTERN = contractRegExp(AGENT_LOOP_CONTRACT.intent.patterns.highStakes);
const MEANING = AGENT_LOOP_CONTRACT.interpretation.risks;

export function classifyRisk(query = '') {
  return HIGH_STAKES_PATTERN.test(String(query)) ? 'high' : 'normal';
}

const wordsOf = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => typeof part?.text === 'string' ? part.text : '').join(' ') : '';

/**
 * The risk the topic of this message already has, or `before` when the message
 * looks like a new topic right after a high-risk one. Shared words are what
 * tells topics apart, and a serious matter can go on in new words. `messages`
 * is the conversation and may end with the message itself. A host that raised
 * the risk while it worked on a message saves `metadata.risk` with it.
 */
export function topicRisk(text, messages) {
  const rows = (Array.isArray(messages) ? messages : []).filter(row => ['user', 'assistant'].includes(row?.role) && !row.isToolResult)
    .map(({ role, content, metadata }, index) => ({ id: String(index), role, content, metadata }));
  let current = rows.findLast(row => row.role === 'user');
  if (!current || wordsOf(current.content).trim() !== String(text || '').trim()) rows.push(current = { id: String(rows.length), role: 'user', content: String(text || '') });
  const asked = rows.filter(row => row.role === 'user' && (row.metadata?.risk === 'high' || row !== current && classifyRisk(wordsOf(row.content)) === 'high'));
  if (!asked.length) return 'normal';
  const { byMessage } = segmentConversationTopics(rows);
  const high = new Set(asked.map(row => byMessage[row.id]));
  if (high.has(byMessage[current.id])) return 'high';
  const previous = rows.findLast(row => row.role === 'user' && row !== current);
  return high.has(byMessage[previous?.id]) ? 'before' : 'normal';
}

// The answering model sees more than the words of one message: what the tools
// found and what the user meant. It says so with this tool, which the host
// answers itself.
export const RAISE_RISK_NAME = 'raise_risk';
export const RAISE_RISK_DEFINITION = Object.freeze({
  name: RAISE_RISK_NAME,
  description: `Mark the task as high risk: ${MEANING.high}. Call it once, as soon as the conversation or a finding shows this, alone or beside ordinary tools; never when a wrong answer has ordinary consequences. It grants no permission.`,
  parameters: { type: 'object', additionalProperties: false, required: ['reason'],
    properties: { reason: { type: 'string', maxLength: 300, description: 'One sentence in the language of the user: what makes it serious.' } } },
});

/** What the answering model is told from the moment the risk is high. */
export const HIGH_RISK_RULES = `This task is high risk now: ${MEANING.high}. From here on rest every claim that matters on what was observed or on established knowledge, keep the two apart, name what is not known, and do not play down a serious sign. This grants no permission, and every approval still applies.`;

/** Beside a message for which `topicRisk` says `before`: the answering model sees the conversation and can tell. */
export const RISK_BEFORE_RULES = `The task before this message was high risk. If this message still concerns the same matter, call ${RAISE_RISK_NAME} before anything else. If it is about something else, treat it like any other message.`;

/** Added to a completion check while the risk is still normal: one more field in an answer that is requested anyway. */
export const RISK_REVIEW_RULES = `\nAlso judge how serious a wrong answer would be, from the whole task and the observations and not from single words. Add "risk":"high" to the JSON when ${MEANING.high}; otherwise "risk":"normal". It changes nothing else about the verdict.`;
