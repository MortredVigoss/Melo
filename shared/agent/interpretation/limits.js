import { denialKey } from '../retrieval/toolNeeds.js';
import { CAPABILITY_NAMES, EFFECT_KINDS } from './schema.js';
import { requestsPicture } from './parse.js';
import { familyReading, readingDecides, readingMissing } from './reading.js';

// The limits of an interpretation in the vocabulary of the turn policy. Only
// limits that hold are listed, so spreading the result can add one and can
// never lift one that a rule, a parent turn or an earlier message has set.
const FLAGS = Object.freeze({ noTools: 'toolsForbidden', noLocalTools: 'localToolsForbidden', noNetwork: 'fetchForbidden', noSearch: 'searchForbidden', contextOnly: 'contextOnly', network: 'fetchForbidden' });

export function interpretedLimits(interpretation) {
  const limits = {};
  const read = familyReading(interpretation, 'restrictions');
  for (const { limit } of read?.restrictions.sources || []) {
    if (FLAGS[limit]) limits[FLAGS[limit]] = true;
    else if (CAPABILITY_NAMES.includes(limit) || EFFECT_KINDS.includes(limit)) limits[denialKey(limit)] = true;
  }
  // The answer rests on the conversation alone, so files on the device are out as well.
  if (limits.contextOnly) limits[denialKey('readFiles')] = limits[denialKey('runCommands')] = true;
  if (limits.toolsForbidden || limits.contextOnly) limits.fetchForbidden = true;
  if (limits.fetchForbidden) limits.searchForbidden = true;
  // Nobody knows whether this message forbids going online. The user is asked
  // before a tool does, instead of taking the silence for a yes.
  if (readingMissing(interpretation, 'restrictions')) limits.networkUnconfirmed = true;
  // Producing media costs the user something. Unless they asked for it in words that were found, they are asked.
  if (readingMissing(interpretation, 'authorization') || readingDecides(interpretation, 'authorization') && !requestsPicture(familyReading(interpretation, 'authorization'))) limits.mediaUnconfirmed = true;
  return limits;
}
