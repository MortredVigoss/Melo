import { AGENT_LOOP_CONTRACT } from './loopContract.js';

// What an answer says about itself, each on a line of its own: [UNCERTAIN: ...] names what it could not settle,
// [DONE: ...] what it carried out, [HIGH RISK: ...] why a mistake in it could do serious harm, and [URGENT] on
// the first line that someone may be in danger now. The markers are the Agent's word to the host, which holds
// them against the record of its tools or acts on them. The Agent has read the conversation and its sources, so
// it can tell; until 2026-12-26 a list of words did ("药", "投资", "tax"), which took the opening hours of a
// pharmacy for a serious matter and a child with a fever for an ordinary one.
// Wherever the model put a marker, it never reaches the user as it is written.
const { source, flags } = AGENT_LOOP_CONTRACT.uncertainty.marker;
const URGENT = /^[ \t]*\[URGENT\][ \t]*(?:\n+|$)/imu, URGENT_START = '[URGENT]';
/** How each marker begins, for a host that shows an answer while it is written. */
export const MARKER_STARTS = Object.freeze(['[UNCERTAIN:', '[DONE:', '[HIGH RISK:', URGENT_START]);

const withoutUrgent = text => text.replace(new RegExp(URGENT.source, URGENT.flags + 'g'), '');

/** The answer without its markers, what it leaves open ('' when nothing) and what else it says about itself. */
export function settleOpenClaim(value) {
  const reply = String(value || ''), said = { UNCERTAIN: new Set(), DONE: new Set(), 'HIGH RISK': new Set() };
  const urgent = URGENT.test(reply);
  const text = withoutUrgent(reply).replace(new RegExp(source, flags + 'g'), (_, kind, claim) => { said[kind.toUpperCase()].add(claim.trim()); return ''; });
  const [claim, done, risk] = Object.values(said).map(rows => [...rows].join('; '));
  return { text: claim || done || risk || urgent ? text.trim() : reply, claim, ...(done ? { done } : {}), ...(risk ? { risk } : {}), ...(urgent ? { urgent } : {}) };
}

/**
 * Whether an answer carries the urgent marker on a line of its own. While it is being written the first line
 * has to be complete; `pending` says that it may still turn out to be the marker, so it is not shown yet.
 */
export function readUrgentMarker(value, finished = false) {
  const text = String(value || ''), start = text.trimStart();
  if (!finished && !start.includes('\n')) return { urgent: false, pending: !!start && URGENT_START.startsWith(start.trimEnd().toUpperCase()), text };
  return URGENT.test(start) ? { urgent: true, pending: false, text: withoutUrgent(start).trimStart() } : { urgent: false, pending: false, text };
}
