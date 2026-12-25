// Approvals feature entry (capability elevation, 2026-10-20): every approval card
// and the «临时授权» list. app.js keeps the queue of requests and posts the answers
// of the file, command and tool cards.
import { installApprovalsController, approvalsActions, focusPromptAfterRender } from './controller.js';
import { approvalsState } from './state.js';
import { renderCapabilityPrompt, renderGrantList, renderTaskScopePrompt } from './view.js';
import { renderFileSafetyCard, renderToolCard } from './operationCard.js';

const CARDS = { file_safety: renderFileSafetyCard, capability: renderCapabilityPrompt, task_scope: renderTaskScopePrompt };

export function installApprovalsFeature(context) {
  installApprovalsController(context);
  return {
    actions: approvalsActions,
    // The card for one queued request of any kind; a plain tool call has none of these kinds.
    renderPrompt: entry => (CARDS[entry.kind] || renderToolCard)(entry),
    renderCapabilityPrompt, renderTaskScopePrompt,
    // Agent settings (one Agent) and Customize → Safety (all Agents).
    renderGrantList,
    // render() hook, after the other restores.
    focusPromptAfterRender,
    getState: () => approvalsState,
  };
}
