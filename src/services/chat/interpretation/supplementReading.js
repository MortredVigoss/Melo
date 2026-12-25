import { requestsPictureNow } from '../../../../shared/agent/interpretation/parse.js';
import { familyReading, readingMissing } from '../../../../shared/agent/interpretation/reading.js';
import { recordReceipt } from '../../../runtime/runBudget.js';
import { reopenTurnQuestion, settleTurnQuestion } from '../../../tools/permissions.js';
import { readSupplements } from '../supplements.js';
import { readingConnection, readTurn } from './turnReading.js';

/**
 * While the turn runs, read what the user adds to it as the message itself was
 * read: by the same connection, on the budget of the turn. What it forbids
 * narrows the turn at once (supplements.js). Its own words can also answer a
 * question about this turn, or make an earlier answer worthless.
 */
export function readTurnSupplements({ chat, config, env, agentModel, attachments, context, signal, budget, modelResponses, createReply }) {
  if (!Object.values(context.interpretation?.modes || {}).includes('model')) return;
  const asked = chat.messages.slice();
  readSupplements(chat.id, context, async (text, earlier) => {
    const reading = await readTurn({ text, attachments: [], messages: [...asked, ...earlier.map(row => ({ role: 'user', content: row.text }))], modes: config.interpretation, env, signal,
      ...readingConnection(config, { attachments, env, agentModel }), ...(createReply ? { createReply } : {}) });
    for (const receipt of reading.receipts || []) { modelResponses.push(receipt); recordReceipt(budget, receipt); }
    // The user agreed to go online before writing words that nobody could read.
    if (readingMissing(reading, 'restrictions')) await reopenTurnQuestion(context, 'network');
    if (requestsPictureNow(familyReading(reading, 'authorization'))) settleTurnQuestion(context, 'media');
    return reading;
  });
}
