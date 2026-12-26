import { compactToolChain } from '../tools/functionCalling.js';
import { fitRequestContext } from '../services/chat/contextBudget.js';

/**
 * One request of a member or a skill, fitted to its model. The fitter drops older messages by itself, so what
 * would end the loop here is a result that does not fit a small model's context even alone: one page window on an
 * 8 000-token model. The older results are condensed, then the newest one too, and the loop goes on with what
 * fits. Until then the loop ended as an error after its tool had run; a skill still did until 2026-12-26.
 */
export function fitMemberRequest({ systemPrompt, messages, toolDefinitions, contextBudget, started }) {
  const fit = kept => ({ messages: kept, request: fitRequestContext({ sections: [{ id: 'instructions', text: systemPrompt, required: true }], messages: kept, toolDefinitions, ...contextBudget }) });
  try { return fit(messages); }
  catch (error) {
    if (error?.code !== 'CONTEXT_BUDGET_EXCEEDED' || !started) throw error;
    let kept = messages;
    for (const keepRecentResults of [1, 0]) {
      const condensed = compactToolChain(kept, { keepRecentResults });
      if (!condensed.changed) continue;
      kept = condensed.messages;
      try { return fit(kept); } catch (again) { if (again?.code !== 'CONTEXT_BUDGET_EXCEEDED') throw again; }
    }
    throw error;
  }
}
