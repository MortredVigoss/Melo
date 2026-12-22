// What one turn may use of its interpretation. The host passes one reading,
// `{ modes, ok, value }`, through the turn. A family gets the value only while
// its own switch says `model`; a missing value always means: use the rules.

export function familyReading(reading, family) {
  return reading?.modes?.[family] === 'model' && reading.ok === true && reading.value ? reading.value : null;
}

/**
 * Whether the family depends on an interpretation that was asked for and did not
 * arrive. A turn without words, or on a connection that is never asked, is
 * `skipped`: there the rules decide as they do without an interpretation.
 */
export function readingMissing(reading, family) {
  return reading?.modes?.[family] === 'model' && reading.skipped !== true && !(reading.ok === true && reading.value);
}
