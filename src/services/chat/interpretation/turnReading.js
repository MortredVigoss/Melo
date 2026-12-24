import { performance } from 'node:perf_hooks';
import { AGENT_LOOP_CONTRACT } from '../../../../shared/agent/loopContract.js';
import { interpretationModes } from '../../../../shared/agent/interpretation/modes.js';
import { visionConnection } from '../../../images/imageSettings.js';
import { turnModel } from '../conversationSelection.js';
import { updateStateAtomically } from '../../../state/stateStore.js';
import { interpretTurn, interpretationConnection } from './turnInterpretation.js';

const kindsOf = attachments => (attachments || []).map(row => String(row?.kind || '').toLowerCase()).filter(Boolean);
const PREVIOUS_MESSAGES = 4;
// No answer was to be expected: nothing to read, or a connection that is never asked.
const SKIPPED = ['NO_TEXT', 'NO_CONNECTION', 'CONNECTION_LIMITED'];

// Both attempts together wait no longer than one may. What is left of it has to be enough for an answer.
const WAIT_MS = AGENT_LOOP_CONTRACT.interpretation.timeoutMs, RETRY_MS = 1500;

export const interpretationDecides = (config, env, family) => interpretationModes(config.interpretation, env?.MELO_INTERPRETATION)[family] === 'model';

/** What an interpretation reads of a conversation. `messages` ends before the current message. */
export function interpretationTurn({ text, attachments, messages }) {
  // A picture the assistant delivered can be meant as well as one the user supplied.
  const asked = messages.map((row, index) => row.role === 'user' ? index : -1).filter(index => index >= 0);
  const recent = messages.slice(asked.at(-PREVIOUS_MESSAGES) ?? 0);
  return { text, messages, attachments: { current: kindsOf(attachments), previous: recent.flatMap(row => ['user', 'assistant'].includes(row.role) ? kindsOf(row.attachments) : []) } };
}

/** The connection that will see this message. A picture read by a separate connection does not send its question anywhere else. */
export function readingConnection(config, { attachments, env, agentModel }) {
  if (!kindsOf(attachments).includes('image')) return { config, agentModel };
  try {
    const visual = visionConnection(config, { model: turnModel(config, env, agentModel) });
    return visual.activeLlmProfileId === config.activeLlmProfileId ? { config, agentModel } :
      // The chosen reader belongs to the main connection; this one is only known to serve its own model.
      { config: { ...visual, interpretation: {} }, model: visual.model, ownModel: true };
  } catch { return { config: null }; } // The turn reports the missing connection itself.
}

/**
 * Read the message before the turn decides anything about it. Resolves without
 * a request while no family is set to `model`, and never rejects.
 */
export async function readTurn({ text, attachments, messages, config, modes: saved, env = {}, agentModel, model, ownModel = false, signal, createReply }) {
  const modes = interpretationModes(saved, env.MELO_INTERPRETATION);
  if (!Object.values(modes).includes('model')) return Object.freeze({ modes });
  if (!text || !config) return Object.freeze({ modes, ok: false, reason: text ? 'NO_CONNECTION' : 'NO_TEXT', skipped: true, receipts: [] });
  const started = performance.now(), left = () => WAIT_MS - (performance.now() - started);
  const attempt = () => interpretTurn({ withinMs: left(), ...interpretationTurn({ text, attachments, messages }), config, env: ownModel ? { ...env, MELO_INTERPRETER_MODEL: '' } : env, signal,
    connection: { ...interpretationConnection(config, env, agentModel), ...(model ? { model } : {}) }, ...(createReply ? { createReply } : {}) });
  let outcome = await attempt();
  // Without a reading of the limits and requests the turn asks before it goes on, or cannot at all. Try once more first, if there is time.
  if ([modes.restrictions, modes.authorization].includes('model') && !outcome.ok && ![...SKIPPED, 'CANCELLED'].includes(outcome.reason) && left() >= RETRY_MS) {
    const again = await attempt();
    outcome = { ...again, durationMs: outcome.durationMs + again.durationMs, receipts: [...outcome.receipts, ...again.receipts] };
  }
  // Members of the turn inherit its context but work on other words, so the reading names its own.
  return Object.freeze({ modes, text, ...outcome, ...(SKIPPED.includes(outcome.reason) ? { skipped: true } : {}) });
}

/** Remember that a message only resumed the task before it, so a later one can find that task in any language. */
export async function persistResumedTask({ home }, messageId, chat) {
  const mark = target => { const message = target?.messages.find(row => row.id === messageId); if (message) message.metadata = { ...message.metadata, resumesTask: true }; };
  await updateStateAtomically(state => { mark(state.chats.find(row => row.id === chat.id)); }, home ? { home } : {});
  mark(chat);
}
