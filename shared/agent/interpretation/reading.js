// What one turn may use of its interpretation. The host passes one reading,
// `{ modes, ok, value }`, through the turn. A family gets the value only while
// its own switch says `model`. A family that is set to `model` and got no answer
// is neutral: it assumes nothing about the message and does not ask the rules.

export function familyReading(reading, family) {
  return reading?.modes?.[family] === 'model' && reading.ok === true && reading.value ? reading.value : null;
}

/** Whether this family takes its decisions from the interpretation in this turn, whether or not one arrived. */
export const readingDecides = (reading, family) => reading?.modes?.[family] === 'model' && reading.skipped !== true;

/**
 * Whether the family depends on an interpretation that was asked for and did not
 * arrive. A turn without words, or on a connection that is never asked, is
 * `skipped`: there the rules decide as they do without an interpretation.
 */
export function readingMissing(reading, family) {
  return readingDecides(reading, family) && !(reading.ok === true && reading.value);
}

/**
 * A yes-or-no field of a family. Null while the rules decide; false when the
 * reading is missing or left the field open, because nothing may be taken for granted then.
 */
export function readFlag(reading, family, field) {
  return readingDecides(reading, family) ? familyReading(reading, family)?.[field] === true : null;
}
