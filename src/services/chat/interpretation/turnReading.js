import { interpretationModes } from '../../../../shared/agent/interpretation/modes.js';
import { visionConnection } from '../../../images/imageSettings.js';
import { turnModel } from '../conversationSelection.js';
import { interpretTurn, interpretationConnection } from './turnInterpretation.js';

const kindsOf = attachments => (attachments || []).map(row => String(row?.kind || '').toLowerCase()).filter(Boolean);
const PREVIOUS_MESSAGES = 4;
// Families whose decisions already follow the interpretation. Another family set
// to `model` is only compared after the turn, so it must not hold the turn.
const CONNECTED = ['intent', 'routing', 'restrictions', 'authorization'];
// No answer was to be expected: nothing to read, or a connection that is never asked.
const SKIPPED = ['NO_TEXT', 'NO_CONNECTION', 'CONNECTION_LIMITED'];

export const interpretationDecides = (config, env, family) => interpretationModes(config.interpretation, env?.MELO_INTERPRETATION)[family] === 'model';

/** What an interpretation reads of a conversation. `messages` ends before the current message. */
export function interpretationTurn({ text, attachments, messages }) {
  return { text, messages, attachments: { current: kindsOf(attachments),
    previous: messages.filter(row => row.role === 'user').slice(-PREVIOUS_MESSAGES).flatMap(row => kindsOf(row.attachments)) } };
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
  if (!CONNECTED.some(family => modes[family] === 'model')) return Object.freeze({ modes });
  if (!text || !config) return Object.freeze({ modes, ok: false, reason: text ? 'NO_CONNECTION' : 'NO_TEXT', skipped: true, receipts: [] });
  const attempt = () => interpretTurn({ ...interpretationTurn({ text, attachments, messages }), config, env: ownModel ? { ...env, MELO_INTERPRETER_MODEL: '' } : env, signal,
    connection: { ...interpretationConnection(config, env, agentModel), ...(model ? { model } : {}) }, ...(createReply ? { createReply } : {}) });
  let outcome = await attempt();
  // Without a reading of the limits and requests the turn asks before it goes on, or cannot at all. Try once more first.
  if ([modes.restrictions, modes.authorization].includes('model') && !outcome.ok && ![...SKIPPED, 'CANCELLED'].includes(outcome.reason)) {
    const again = await attempt();
    outcome = { ...again, durationMs: outcome.durationMs + again.durationMs, receipts: [...outcome.receipts, ...again.receipts] };
  }
  // Members of the turn inherit its context but work on other words, so the reading names its own.
  return Object.freeze({ modes, text, ...outcome, ...(SKIPPED.includes(outcome.reason) ? { skipped: true } : {}) });
}
