import { AGENT_LOOP_CONTRACT } from './loopContract.js';

// An answer says itself what it could not settle, on its last line: [UNCERTAIN: ...]. The marker is the
// Agent's word to the host. Wherever the model put it, it never reaches the user as it is written.
const { source, flags } = AGENT_LOOP_CONTRACT.uncertainty.marker;

/** The answer without its marker, and what the marker named ('' when there is none). */
export function settleOpenClaim(value) {
  const reply = String(value || ''), claims = [];
  const text = reply.replace(new RegExp(source, flags + 'g'), (_, claim) => { if (!claims.includes(claim.trim())) claims.push(claim.trim()); return ''; });
  return claims.length ? { text: text.trim(), claim: claims.join('; ') } : { text: reply, claim: '' };
}
