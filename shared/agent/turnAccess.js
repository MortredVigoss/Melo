import { AGENT_LOOP_CONTRACT } from './loopContract.js';
import { getRequestNetworkPolicy, requestAllowsTool, usesNetwork } from './retrieval/requestPolicy.js';
import { denialKey } from './retrieval/toolNeeds.js';
import { interpretedLimits } from './interpretation/limits.js';
import { resolvedRequestGoal } from './search.js';

// This is the entire set of restrictions a turn can inherit. Positive
// capabilities, prompt text and credentials never enter this projection.
export const TURN_LIMITS = Object.freeze([
  'toolsForbidden', 'localToolsForbidden', 'fetchForbidden', 'searchForbidden',
  'publicSocialOnly', 'appSearchForbidden', 'contextOnly', 'localSearch', 'imageAnalysisOnly', 'networkUnconfirmed', 'mediaUnconfirmed',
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

/** The rules and the interpretation each may add a limit; neither can lift one the other found. */
export function initialTurnPolicy(text = '', messages = [], interpretation = null) {
  const goal = resolvedRequestGoal(text, messages, interpretation);
  // Whoever finds that this message resumes a task keeps the limits of that task.
  const others = new Set([resolvedRequestGoal(text, messages), text]);
  others.delete(goal);
  return narrowTurnPolicy(getRequestNetworkPolicy(goal), ...[...others].map(value => getRequestNetworkPolicy(value)), interpretedLimits(interpretation));
}

/** By name alone: a host that knows the arguments of a call can ask less often. */
export const needsConfirmation = (name, limits = {}) => limits.networkUnconfirmed === true && usesNetwork(name) ||
  limits.mediaUnconfirmed === true && ['image', 'image_generation'].includes(name);

// Portable bridge. Persist only restriction bits. An unavailable or malformed
// saved policy cannot restore permissions. Filtering tools is always a subset
// of the host's own catalog, never a way of introducing a new tool.
export function turnAccess({ policy, text, messages, texts = [], tools = [], denied = false, interpretation = null } = {}) {
  const invalid = policy !== undefined && (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
    Object.keys(policy).some(key => !TURN_LIMITS.includes(key) || typeof policy[key] !== 'boolean'));
  const initial = text === undefined ? undefined : initialTurnPolicy(text, messages, interpretation);
  const limits = narrowTurnPolicy({}, invalid || denied ? {toolsForbidden:true} : policy, initial,
    ...texts.map(value => getRequestNetworkPolicy(value)), interpretedLimits(interpretation));
  const permitted = tools.filter(name => typeof name === 'string' && name && requestAllowsTool(name, limits));
  return {policy:limits, restricted:Object.keys(limits).length > 0,
    // A tool the user has to be asked about is not allowed until the host has asked.
    allowed:permitted.filter(name => !needsConfirmation(name, limits)),
    ...(permitted.some(name => needsConfirmation(name, limits)) ? {confirm:permitted.filter(name => needsConfirmation(name, limits))} : {})};
}
