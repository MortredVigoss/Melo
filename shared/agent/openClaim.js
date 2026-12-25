import { AGENT_LOOP_CONTRACT } from './loopContract.js';

// What an answer says about itself, each on a line at its end: [UNCERTAIN: ...] names what it could not settle,
// [DONE: ...] what it carried out. The markers are the Agent's word to the host, which holds them against the
// record of its tools. Wherever the model put them, they never reach the user as they are written.
const { source, flags } = AGENT_LOOP_CONTRACT.uncertainty.marker;

/** The answer without its markers, what it leaves open ('' when nothing) and, when it says so, what it did. */
export function settleOpenClaim(value) {
  const reply = String(value || ''), said = { UNCERTAIN: new Set(), DONE: new Set() };
  const text = reply.replace(new RegExp(source, flags + 'g'), (_, kind, claim) => { said[kind.toUpperCase()].add(claim.trim()); return ''; });
  const claim = [...said.UNCERTAIN].join('; '), done = [...said.DONE].join('; ');
  return { text: claim || done ? text.trim() : reply, claim, ...(done ? { done } : {}) };
}
