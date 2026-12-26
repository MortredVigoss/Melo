// What a reading of a message found, as the interpretation returns it. The tests
// state the limit; no word of the message decides it.
export const limitsFound = (...limits) => ({ ok: true, modes: { restrictions: 'model' }, value: { restrictions: { sources: limits.map(limit => ({ limit, source: 'message' })) } } });

/** Reads the messages sent while a turn runs. `found`: text → the limits it sets. For readSupplements(). */
export const limitsReader = found => async text => limitsFound(...(found[text] || []));
