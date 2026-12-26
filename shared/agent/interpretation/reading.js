// What one turn may use of its interpretation. The host passes one reading,
// `{ modes, ok, value }`, through the turn. A family gets the value only while
// its own switch says `model`. Without a value the answering model understands
// the message by itself, as it does while the switch says `rules`. A turn whose
// limits or authorizations were to be read and were not asks the user as well
// before it goes online or produces media (`readingMissing`).

export function familyReading(reading, family) {
  return reading?.modes?.[family] === 'model' && reading.ok === true && reading.value ? reading.value : null;
}

/** Whether this family takes its decisions from the interpretation in this turn. */
export const readingDecides = (reading, family) => familyReading(reading, family) !== null;

/**
 * Whether the family depends on an interpretation that was asked for and did not
 * arrive. A turn without words, or on a connection that is never asked, is
 * `skipped`: there nothing was to be read and nothing is asked.
 */
export function readingMissing(reading, family) {
  return reading?.modes?.[family] === 'model' && reading.skipped !== true && !readingDecides(reading, family);
}

/**
 * A yes-or-no field of a family. Null when nobody has read it; false when an
 * answer left the field open, because nothing may be taken for granted then.
 */
export function readFlag(reading, family, field) {
  return readingDecides(reading, family) ? familyReading(reading, family)[field] === true : null;
}
