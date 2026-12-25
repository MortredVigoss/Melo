import { classifyRisk, HIGH_RISK_RULES } from '../../../../shared/agent/riskLevel.js';
import { buildUncertaintySignalingRules } from '../../../retrieval/selfVerification.js';
import { intentRequiresVerification } from '../../../retrieval/intentRouter.js';
import { updateStateAtomically } from '../../../state/stateStore.js';

/**
 * How serious the current turn is, in one place. It starts from the judgement
 * of the message and can only rise while the turn runs, so whoever delivers the
 * answer reads `level` then and not the judgement made at the start.
 * It is a fact about the task: nothing reads a permission from it.
 */
export function createTurnRisk({ sseEmitter, save = async () => {} } = {}) {
  let level = 'normal';
  // The words of a message are judged again in every later turn. What they do not show is saved with it.
  const rise = async (outputMessageId, reason) => {
    level = 'high';
    sseEmitter?.('execution_event', { kind: 'pipeline', id: 'risk:raised', module: 'compute', messageId: 'stage.risk', status: 'completed', ...(reason ? { output: reason } : { outputMessageId }) });
    try { await save(); } catch (error) { console.warn(`[turn.risk] ${error.message}`); }
  };
  return Object.freeze({
    get level() { return level; },
    async start(classification, text) {
      if (level === 'high' || classification?.riskLevel !== 'high') return;
      if (classification.riskFromTopic) await rise('output.riskTopic');
      else if (classifyRisk(text) === 'high') level = 'high';
      else await rise('output.riskMessage');
    },
    /** `source`: 'lead', 'supplement' or 'check'. True when this call raised it. */
    async raise(source, reason = '') {
      if (level === 'high') return false;
      await rise({ supplement: 'output.riskSupplement', check: 'output.riskCheck' }[source] || 'output.riskTask', String(reason || '').trim().slice(0, 300));
      return true;
    },
  });
}

// A small local window is already full of instructions and tool texts: one more would push out the
// summary of the conversation. There the other two sources still raise the risk.
const SMALL_WINDOW_TOKENS = 32_000;

/** Whether the answering model may raise the risk itself in this turn. */
export const offersRiskTool = turn => turn.risk?.level === 'normal' && !(turn.contextBudget?.totalTokens <= SMALL_WINDOW_TOKENS);

/** What the answering model reads once when the risk rises: from then on the rules of a turn that started high hold. */
export const raisedRiskNotice = () => `${HIGH_RISK_RULES}\n${buildUncertaintySignalingRules()}`;

/** The same question as `intentRequiresVerification`, with what came out during the turn. */
export const turnRequiresVerification = (turn, graphState) => turn.risk?.level === 'high' || intentRequiresVerification(graphState.classification || graphState.intent);

/** Later turns of the topic find the risk on the message that was being answered. */
export async function saveMessageRisk({ home }, chat) {
  const messageId = chat.messages?.findLast(row => row.role === 'user')?.id;
  if (!messageId) return;
  const mark = target => { const message = target?.messages.find(row => row.id === messageId); if (message) message.metadata = { ...message.metadata, risk: 'high' }; };
  await updateStateAtomically(state => { mark(state.chats.find(row => row.id === chat.id)); }, home ? { home } : {});
  mark(chat);
}
