import { join } from 'node:path';
import { INTERPRETATION_FAMILIES } from '../../../../shared/agent/interpretation/modes.js';
import { writeBatch } from '../../../runtime/performanceTrace.js';
import { interpretationDifferences, interpretationView, rulesView } from './rulesView.js';
import { interpretTurn, interpretationConnection } from './turnInterpretation.js';
import { interpretationTurn, turnModes } from './turnReading.js';

// Several rules backtrack for seconds on a long paste. A comparison is not
// worth holding the process for, so longer conversations are only counted.
const COMPARED_CHARS = 4000;
const COMPARED_HISTORY_CHARS = 20_000;

/** The conversation as it stood when the message arrived. The stored list may already hold the reply. */
function messagesBefore(chat, message) {
  const at = chat.messages.findIndex(row => row.id === message.id);
  return chat.messages.slice(0, at < 0 ? chat.messages.length : at);
}

/**
 * After the reply is saved, read the same message once more by interpretation
 * and append the fields that differ from the rules to a local log. Runs outside
 * the turn: it spends none of its budget and none of its results reach it.
 * The log holds names and values of fields only, never text of the user.
 */
export async function runShadowInterpretation({ chat, message, text, config, env = {}, agentModel, home, identity = {}, otherConnection = false, reading = null, createReply }) {
  const modes = reading?.modes || turnModes({ modes: config.interpretation, config, env, agentModel });
  const families = INTERPRETATION_FAMILIES.filter(family => modes[family] !== 'rules');
  // A picture read by a separate connection must not also reach this one.
  if (!families.length || !text || otherConnection && !reading?.receipts) return null;
  const turn = interpretationTurn({ text, attachments: message.attachments, messages: messagesBefore(chat, message) });
  // A turn that already asked is not read twice, whether or not it got an answer.
  const outcome = reading?.receipts ? reading : await interpretTurn({ ...turn, config, env, connection: interpretationConnection(config, env, agentModel), ...(createReply ? { createReply } : {}) });
  const compared = outcome.ok && text.length <= COMPARED_CHARS &&
    turn.messages.reduce((sum, row) => sum + String(row?.content || '').length, 0) <= COMPARED_HISTORY_CHARS;
  const usage = outcome.receipts.at(-1)?.usage;
  const row = { at: new Date().toISOString(), ...identity, model: outcome.model || null, cached: outcome.cached === true, ok: outcome.ok,
    ...(outcome.ok ? compared ? {} : { reason: 'TOO_LONG' } : { reason: outcome.reason }), durationMs: outcome.durationMs, ...(usage ? { usage } : {}),
    families, decided: families.filter(family => modes[family] === 'model' && outcome.ok), truncated: outcome.value?.truncated === true, compared,
    unverifiedLimits: outcome.value?.restrictions.sources.filter(entry => entry.source === 'unverified').length ?? 0,
    differences: compared ? interpretationDifferences(rulesView(turn, families), interpretationView(outcome.value)) : [] };
  if (home) writeBatch(join(home, 'desktop/logs/interpretation.jsonl'), [row]);
  return row;
}
