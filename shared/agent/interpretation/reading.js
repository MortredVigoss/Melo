// What one turn may use of its interpretation. The host passes one reading,
// `{ modes, ok, value }`, through the turn. A family gets the value only while
// its own switch says `model`. When a family is set to `model` and no answer
// arrived, the rules decide for it, as they do while its switch says `rules`.
// They miss limits and requests in words they do not know, so a turn whose
// limits or authorizations went unread asks the user as well (`readingMissing`).

export function familyReading(reading, family) {
  return reading?.modes?.[family] === 'model' && reading.ok === true && reading.value ? reading.value : null;
}

/** Whether this family takes its decisions from the interpretation in this turn. */
export const readingDecides = (reading, family) => familyReading(reading, family) !== null;

/**
 * Whether the family depends on an interpretation that was asked for and did not
 * arrive. A turn without words, or on a connection that is never asked, is
 * `skipped`: there the rules decide without a further question.
 */
export function readingMissing(reading, family) {
  return reading?.modes?.[family] === 'model' && reading.skipped !== true && !readingDecides(reading, family);
}

/**
 * A yes-or-no field of a family. Null while the rules decide; false when an
 * answer left the field open, because nothing may be taken for granted then.
 */
export function readFlag(reading, family, field) {
  return readingDecides(reading, family) ? familyReading(reading, family)[field] === true : null;
}
