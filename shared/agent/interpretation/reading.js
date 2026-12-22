// What one turn may use of its interpretation. The host passes one reading,
// `{ modes, ok, value }`, through the turn. A family gets the value only while
// its own switch says `model`; a missing value always means: use the rules.

export function familyReading(reading, family) {
  return reading?.modes?.[family] === 'model' && reading.ok === true && reading.value ? reading.value : null;
}

/** Whether the family depends on an interpretation that this turn does not have. */
export function readingMissing(reading, family) {
  return reading?.modes?.[family] === 'model' && !(reading.ok === true && reading.value);
}
