// The thinking level the user picks for a conversation. Loaded by the page and by the server, so that
// what the composer shows and what the request carries come from the same rules.
import { reasoningAppearance } from './reasoningAppearance.js';
import { codexReasoningEffort } from './modelCatalog.js';

// The four levels the user sees, with the effort names that can stand for each, the preferred one first.
const EFFORTS = { low: ['low', 'minimal', 'none'], medium: ['medium'], high: ['high'], max: ['max', 'xhigh', 'ultra'] };

/** The levels this model declares, as `{ tier, effort }`. Empty when there is nothing to choose between. */
export function reasoningLevels(capabilities = {}) {
  const declared = capabilities.reasoning === false ? [] : capabilities.reasoningEfforts || [];
  const levels = Object.entries(EFFORTS).flatMap(([tier, names]) => {
    const effort = names.find(name => declared.includes(name));
    return effort ? [{ tier, effort }] : [];
  });
  return levels.length > 1 ? levels : [];
}

/** A stored choice names the model it was made for, so it never raises the level of another one. */
export function normalizeReasoningChoice(value) {
  const { effort, model } = value || {};
  return typeof effort === 'string' && /^[a-z_-]{1,32}$/.test(effort) && typeof model === 'string' && model && model.length <= 180
    && !/[\x00-\x1f]/.test(model) ? { effort, model } : null;
}

/** The effort to send for this choice, or null when the model is another one or does not offer it. */
export function chosenEffort(choice, model, capabilities) {
  return choice && choice.model === model && reasoningLevels(capabilities).some(level => level.effort === choice.effort) ? choice.effort : null;
}

/**
 * What the next request runs at. `tier` is null when the service decides and does not say how;
 * `usual` is the same for a request without a choice, `declared` whether the service said which levels there are. `configured` is the environment override of a ChatGPT connection.
 */
export function reasoningState({ choice, model, authMode, capabilities = {}, configured = '' }) {
  const effort = chosenEffort(choice, model, capabilities);
  const usual = reasoningAppearance(capabilities.reasoning === false ? null
    : authMode === 'codex' ? codexReasoningEffort(configured, capabilities) : capabilities.defaultReasoningEffort);
  const declared = capabilities.reasoning === false || Array.isArray(capabilities.reasoningEfforts);
  return { model, declared, levels: reasoningLevels(capabilities), effort, usual, tier: effort ? reasoningAppearance(effort) : usual };
}
