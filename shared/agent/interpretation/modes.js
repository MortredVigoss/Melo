import { AGENT_LOOP_CONTRACT } from '../loopContract.js';

// Which reader decides each family: the lexical rules, the rules with the
// interpretation recorded beside them, or the interpretation. An unknown or
// missing choice always keeps the rules.
const POLICY = AGENT_LOOP_CONTRACT.interpretation;
export const INTERPRETATION_FAMILIES = POLICY.families;
export const INTERPRETATION_MODES = POLICY.modes;
// Decided on this device after or beside the turn, without the interpretation of
// the message. They share its settings but never cause a request for it.
const LOCAL_FAMILIES = POLICY.localFamilies;
const SAVED = [...POLICY.families, ...LOCAL_FAMILIES];

const mode = value => {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return POLICY.modes.includes(name) ? name : null;
};

/** Saved shape: only valid family choices survive, plus an optional model name. */
export function normalizeInterpretation(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const saved = {};
  for (const family of SAVED) if (mode(source[family])) saved[family] = mode(source[family]);
  if (typeof source.model === 'string' && source.model.trim()) saved.model = source.model.trim().slice(0, 200);
  return saved;
}

/** `shadow`, or `family=mode,family=mode`. Later entries win; invalid entries are ignored. A bare mode means the families of the turn. */
export function parseInterpretationOverride(text) {
  const result = {};
  for (const entry of String(text || '').split(',')) {
    const [left, right] = entry.split('=').map(part => part.trim());
    if (right === undefined) {
      if (mode(left)) for (const family of POLICY.families) result[family] = mode(left);
    } else if (SAVED.includes(left) && mode(right)) result[left] = mode(right);
  }
  return result;
}

export function interpretationModes(saved, override = '') {
  const choices = { ...normalizeInterpretation(saved), ...parseInterpretationOverride(override) };
  return Object.freeze(Object.fromEntries(POLICY.families.map(family => [family, choices[family] || POLICY.defaultMode])));
}


/** Whether a local family uses its model. It has nothing to compare in the background, so `shadow` keeps the rules. */
export function localFamilyDecides(saved, override, family) {
  return LOCAL_FAMILIES.includes(family) && ({ ...normalizeInterpretation(saved), ...parseInterpretationOverride(override) })[family] === 'model';
}
