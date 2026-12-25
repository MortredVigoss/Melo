import { isTranslationRequest } from './requestPolicy.js';
import { AGENT_LOOP_CONTRACT, contractRegExp } from '../loopContract.js';
import { familyReading, readingDecides } from '../interpretation/reading.js';
import { classifyRisk, topicRisk } from '../riskLevel.js';

export { classifyRisk };

// Rule patterns, thresholds and the classifier prompt are shared with the
// iPhone finalize step (shared/protocol/agent-loop.json).
const INTENT = AGENT_LOOP_CONTRACT.intent;
const GREETING_PATTERN = contractRegExp(INTENT.patterns.greeting);
const CREATIVE_PATTERN = contractRegExp(INTENT.patterns.creative);
const CODING_PATTERN = contractRegExp(INTENT.patterns.coding);
const FACTUAL_MARKERS = contractRegExp(INTENT.patterns.factualEn);
const FACTUAL_CN_MARKERS = contractRegExp(INTENT.patterns.factualCn);
const SHORT_ACK_PATTERN = contractRegExp(INTENT.patterns.shortAck);
const CONTEXTUAL_REPLY_PATTERN = contractRegExp(INTENT.patterns.contextualReply);
const QUESTION_MARK_PATTERN = contractRegExp(INTENT.patterns.questionMark);

export async function classifyRequest(userMessage, options = {}) {
  options.signal?.throwIfAborted();
  return classifyLocalRequest(userMessage, options);
}

// `riskFromTopic`: the message itself did not show the risk. `riskBefore`: the topic just left was high risk.
function classified(taskType, own, topic) {
  const riskLevel = own === 'high' || topic === 'high' ? 'high' : 'normal';
  return { taskType, riskLevel, requiresVerification: intentRequiresVerification({ taskType, riskLevel }), ...(own === 'high' ? {} : topic === 'high' ? { riskFromTopic: true } : topic === 'before' ? { riskBefore: true } : {}) };
}

/**
 * `options.interpretation` is the reading of this turn. What it could not tell
 * stays an ordinary question whose facts are checked; the answering model reads
 * the message itself, and no word list guesses in its place.
 */
export function classifyLocalRequest(userMessage, options = {}) {
  if (readingDecides(options.interpretation, 'intent')) {
    const read = familyReading(options.interpretation, 'intent'), taskType = read.taskType || 'factual';
    // A message that may belong to the previous task cannot lower the risk that task had.
    const inherited = read.continuesPrevious !== false && classifyLocalRequest(userMessage, { contextMessages: options.contextMessages }).riskLevel === 'high';
    return classified(taskType, taskType === 'high-stakes' || inherited ? 'high' : read.risk || 'normal', topicRisk(userMessage, options.contextMessages));
  }
  let taskType = classifyByRules(userMessage) || 'factual';
  let riskText = String(userMessage || '');
  const contextualReply = CONTEXTUAL_REPLY_PATTERN.test(riskText.trim());
  if (contextualReply && Array.isArray(options.contextMessages)) {
    const turns = options.contextMessages.filter(message => message?.role === 'user');
    if (turns.at(-1)?.content === userMessage) turns.pop();
    const previous = turns.at(-1)?.content;
    if (typeof previous === 'string' && previous.trim()) {
      taskType = classifyByRules(previous) || 'factual';
      riskText = `${previous}\n${riskText}`;
    }
  }
  return classified(taskType, taskType === 'high-stakes' ? 'high' : classifyRisk(riskText), topicRisk(userMessage, options.contextMessages));
}


// Exported for the shared agent-loop contract fixtures (the iPhone ports this
// rule step; null means "ambiguous — use the conservative local fallback").
export function classifyByRules(query) {
  const text = String(query || '').trim();
  if (!text) {
    return 'casual';
  }

  if (SHORT_ACK_PATTERN.test(text) || GREETING_PATTERN.test(text)) {
    return 'casual';
  }
  if (isTranslationRequest(text)) return 'creative';
  // Action-word patterns (CREATIVE/CODING) must be checked BEFORE topic-word
  // patterns (HIGH_STAKES). Otherwise a request like "写一篇关于投资的科普"
  // (write an article about investing) would be misrouted to high-stakes
  // because the topic "投资" appears, even though the user is asking for
  // creative writing, not personalized financial advice.
  if (CODING_PATTERN.test(text)) {
    return 'coding';
  }
  if (CREATIVE_PATTERN.test(text)) {
    return 'creative';
  }
  if (classifyRisk(text) === 'high') {
    return 'high-stakes';
  }

  const hasQuestionMark = QUESTION_MARK_PATTERN.test(text);
  const hasFactualEn = FACTUAL_MARKERS.test(text);
  const hasFactualCn = FACTUAL_CN_MARKERS.test(text);
  if (hasQuestionMark || hasFactualEn || hasFactualCn) {
    return 'factual';
  }


  return null;
}

// Intent remains a local context/verification label. Smart routing owns the only
// optional classifier request, with the same turn budget and connection boundary.
export async function classifyIntent(userMessage, { signal } = {}) {
  signal?.throwIfAborted();
  return classifyByRules(userMessage) || 'factual';
}

export function intentRequiresVerification(intent) {
  if (intent && typeof intent === 'object') {
    return intent.riskLevel === 'high' || intentRequiresVerification(intent.taskType);
  }
  return intent === 'factual' || intent === 'high-stakes';
}

export function intentAllowsUncertaintyMarker(intent) {
  return intentRequiresVerification(intent);
}

// Only standalone greetings skip retrieval. Ongoing acknowledgements keep context.
export function isStandaloneGreeting({ text = '', messages = [], compactSummary = '', interpretation = null } = {}) {
  const only = messages[0];
  const opening = !messages.length || (messages.length === 1 && only?.role === 'user' &&
    typeof only.content === 'string' && only.content.trim() === text.trim() && !only.attachments?.length);
  if (readingDecides(interpretation, 'intent')) {
    const read = familyReading(interpretation, 'intent');
    return opening && !compactSummary && read?.taskType === 'casual' && read.risk === 'normal' && read.needsCurrentData === false &&
      !read.effects.length && !read.restrictions.sources.length;
  }
  return opening && !compactSummary &&
    (GREETING_PATTERN.test(text.trim()) || SHORT_ACK_PATTERN.test(text.trim()));
}

export function intentOperation(input = {}) {
  if (input.action === 'rules') return classifyByRules(input.text);
  if (input.action === 'risk') return classifyRisk(input.text);
  return classifyLocalRequest(input.text, { contextMessages: input.messages, interpretation: input.interpretation });
}
