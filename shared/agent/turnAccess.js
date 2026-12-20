import { getRequestNetworkPolicy, requestAllowsTool } from './retrieval/requestPolicy.js';
import { imageAmendment, imageConstraints } from './imagePlan.js';
import { resolvedRequestGoal } from './search.js';

// This is the entire set of restrictions a turn can inherit. Positive
// capabilities, prompt text and credentials never enter this projection.
export const TURN_LIMITS = Object.freeze([
  'toolsForbidden', 'localToolsForbidden', 'fetchForbidden', 'searchForbidden',
  'publicSocialOnly', 'appSearchForbidden', 'contextOnly', 'localSearch', 'imageAnalysisOnly',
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

export function initialTurnPolicy(text = '', messages = []) {
  const goal = resolvedRequestGoal(text, messages);
  const resolved = getRequestNetworkPolicy(goal);
  return narrowTurnPolicy(resolved, goal === text ? undefined : getRequestNetworkPolicy(text));
}

// An original instruction can be reloaded after interruption. Only user
// amendments are allowed to supersede a plan that has already been admitted.
export function amendmentAccess(text, plan) {
  const policy = getRequestNetworkPolicy(text);
  const imageStop = policy.toolsForbidden ? 'IMAGE_PERMISSION_REVOKED' : imageAmendment(text, plan);
  return {policy: imageStop ? narrowTurnPolicy(policy,{imageAnalysisOnly:true}) : policy, imageStop};
}

// Portable bridge. Persist only restriction bits. An unavailable or malformed
// saved policy cannot restore permissions. Filtering tools is always a subset
// of the host's own catalog, never a way of introducing a new tool.
export function turnAccess({ policy, text, messages, plan, grouping, amendments = [], texts = [], tools = [], denied = false } = {}) {
  const invalid = policy !== undefined && (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
    Object.keys(policy).some(key => !TURN_LIMITS.includes(key) || typeof policy[key] !== 'boolean'));
  const initial = text === undefined ? undefined : initialTurnPolicy(text, messages);
  const changes = [...texts,...amendments].filter(note => note !== text);
  const bound = plan ?? {grouping: grouping ?? (changes.length && text ? imageConstraints(text).grouping : 'unspecified')};
  const decisions = changes.map(note => amendmentAccess(note,bound));
  const limits = narrowTurnPolicy({}, invalid || denied ? {toolsForbidden:true} : policy, initial,
    ...decisions.map(d => d.policy));
  const imageStop = decisions.find(d => d.imageStop)?.imageStop;
  return {...(imageStop && {imageStop}),policy:limits, restricted:Object.keys(limits).length > 0,
    allowed:tools.filter(name => typeof name === 'string' && name && requestAllowsTool(name, limits))};
}
