import { AGENT_LOOP_CONTRACT } from './loopContract.js';
import { denialKey } from './retrieval/toolNeeds.js';
import { interpretedLimits } from './interpretation/limits.js';

// This is the entire set of restrictions a turn can inherit. Positive
// capabilities, prompt text and credentials never enter this projection.
export const TURN_LIMITS = Object.freeze([
  'toolsForbidden', 'localToolsForbidden', 'fetchForbidden', 'searchForbidden',
  'contextOnly', 'imageAnalysisOnly', 'networkUnconfirmed', 'mediaUnconfirmed',
  ...[...AGENT_LOOP_CONTRACT.capabilityElevation.booleanCapabilities, ...Object.keys(AGENT_LOOP_CONTRACT.interpretation.effectKinds)].map(denialKey),
]);

export function narrowTurnPolicy(base = {}, ...sources) {
  const result = {...base};
  for (const source of sources) {
    for (const key of TURN_LIMITS) if (source?.[key] === true) result[key] = true;
  }
  // Normalize partial restrictions, including restored/legacy snapshots.
  if (result.toolsForbidden || result.contextOnly) result.fetchForbidden = true;
  if (result.fetchForbidden) result.searchForbidden = true;
  return Object.freeze(result);
}

export function hasNewLimits(previous, next) {
  return TURN_LIMITS.some(key => next?.[key] === true && !previous?.[key]);
}

/** The limits a turn starts with: what a reading of its message found, or could not find out. */
export const initialTurnPolicy = (interpretation = null) => narrowTurnPolicy({}, interpretedLimits(interpretation));
