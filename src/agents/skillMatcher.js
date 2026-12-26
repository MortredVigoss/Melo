// Which skills of an Agent a turn carries, and how.
//
// The instructions of a prompt skill stand in the prompt from the start when they are meant for every turn, or when
// the message names the skill or one of the triggers its author wrote. Every other skill is a tool whose description
// says what it is for: the model reads the request and decides. Until 2026-12-26 a prompt skill without a matching
// word was left out and the model never learned that it existed; from the seventeenth skill on, a score made of
// shared words, tags and how recently a skill had run decided which ones it heard of.

/** Skills that keep their full text or definition in every request. */
const DIRECT = 16;

/** The needle as a whole word; "ship" is not in "shipping". Text without spaces between words has no such border. */
function hasWordMatch(message, needle) {
  const text = message.toLowerCase(), word = String(needle || '').toLowerCase();
  if (!word || !text.includes(word)) return false;
  return !/^[a-z0-9-]+$/.test(word) || new RegExp(`(?:^|[^a-z0-9])${word}(?:$|[^a-z0-9])`, 'u').test(text);
}

/**
 * `inPrompt`: prompt skills whose instructions go into the prompt. `asTools`: all others, the ones the message names
 * first; from the seventeenth on they are `deferrable` (deferredTools.js), so a long list costs a line each.
 * `recalled`: related by meaning (skillRecall.js). With `byMeaning` that replaces the trigger words. A skill adds
 * instructions and nothing else, so its name is enough: when the user says not to use it, the model reads that.
 */
export function selectTurnSkills(skills, instruction, { recalled = [], byMeaning = false } = {}) {
  const enabled = (skills || []).filter(skill => skill?.enabled), related = new Set(recalled);
  const says = values => values.some(value => hasWordMatch(String(instruction || ''), value));
  const named = skill => says([skill.name, skill.id]) || !byMeaning && says(skill.triggers || []);
  const ahead = (list, first) => [...list.filter(first), ...list.filter(skill => !first(skill))];
  const always = skill => (skill.tags || []).includes('always-on') || !skill.triggers?.length && !skill.tags?.length;
  const asked = skill => named(skill) || related.has(skill.id);
  const inPrompt = ahead(enabled.filter(skill => skill.type !== 'executable' && (always(skill) || asked(skill))), asked).slice(0, DIRECT);
  const asTools = ahead(enabled.filter(skill => !inPrompt.includes(skill)), asked);
  return { inPrompt, asTools: asTools.map((skill, index) => index < DIRECT ? skill : { ...skill, deferrable: true }) };
}
