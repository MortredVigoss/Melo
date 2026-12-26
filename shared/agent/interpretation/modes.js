import { AGENT_LOOP_CONTRACT } from '../loopContract.js';
import { PROVIDER_DEFAULTS } from '../providerDefaults.js';

// Who understands each family of a message. `model`: a small request of its own
// reads the message before the turn. `rules`: nobody reads it separately; the
// answering model understands it like the rest of the conversation (the families
// of this device, skills and memory, use their local rules). Without a valid
// choice of the user each family follows its own default in the contract. A
// separate reading was earned by the readers that were evaluated; with any other
// one, or for a host that does not name its reader, the default is `rules`.
const POLICY = AGENT_LOOP_CONTRACT.interpretation;
const MEASURED = PROVIDER_DEFAULTS.auxiliary.measuredInterpreters;
export const INTERPRETATION_FAMILIES = POLICY.families;
export const INTERPRETATION_MODES = POLICY.modes;
// Decided on this device after or beside the turn, without the interpretation of
// the message. They share its settings but never cause a request for it.
const LOCAL_FAMILIES = POLICY.localFamilies;
const SAVED = [...POLICY.families, ...LOCAL_FAMILIES];

// `shadow` compared the word rules with a reading. Both went on 2026-12-26; a saved one had left the decision to the rules.
const RENAMED = { shadow: 'rules' };
const mode = value => {
  const said = typeof value === 'string' ? value.trim().toLowerCase() : '', name = RENAMED[said] || said;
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

/** `model`, or `family=mode,family=mode`. Later entries win; invalid entries are ignored. A bare mode means the families of the turn. */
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

/** Whether the live evaluation covered this model on this kind of connection. */
export const measuredReader = reader => Object.hasOwn(MEASURED, reader?.authMode ?? '') && MEASURED[reader.authMode].includes(reader.model);

const RULES = Object.freeze(Object.fromEntries(POLICY.families.map(family => [family, 'rules'])));
const defaults = measured => measured ? POLICY.defaultModes : { ...POLICY.defaultModes, ...RULES };
const resolved = (saved, override, measured = false) => ({ ...defaults(measured), ...normalizeInterpretation(saved), ...parseInterpretationOverride(override) });

/** `measured`: whether `measuredReader` holds for the reader of this turn. */
export function interpretationModes(saved, override = '', measured = false) {
  const choices = resolved(saved, override, measured);
  return Object.freeze(Object.fromEntries(POLICY.families.map(family => [family, choices[family]])));
}

/** Whether a local family uses its model. */
export function localFamilyDecides(saved, override, family) {
  return LOCAL_FAMILIES.includes(family) && resolved(saved, override)[family] === 'model';
}

/** One row per family for a settings page: what is saved (null follows the default), what applies and whether this process overrides it. */
export function interpretationSettings(saved, override = '', measured = false) {
  const choices = normalizeInterpretation(saved), overrides = parseInterpretationOverride(override), values = resolved(saved, override, measured), standard = defaults(measured);
  return SAVED.map(family => ({ family, modes: POLICY.modes, default: standard[family], saved: choices[family] || null, value: values[family], overridden: Object.hasOwn(overrides, family) }));
}

/**
 * Apply the choices of a settings page to the saved ones. Null follows the
 * default again. Anything unknown is refused instead of being dropped, so a
 * page never reports a choice as saved that was not.
 */
export function updateInterpretation(saved, patch) {
  const next = normalizeInterpretation(saved);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid interpretation settings.');
  for (const [family, value] of Object.entries(patch)) {
    if (!SAVED.includes(family) || value !== null && !POLICY.modes.includes(value)) throw new Error('Invalid interpretation settings.');
    if (value === null) delete next[family]; else next[family] = value;
  }
  return next;
}
