import { possibleEffects, requestedEffects } from './parse.js';
import { familyReading } from './reading.js';

/**
 * What the words of the user ask to be carried out, kept with the goal so that
 * the check of the answer does not have to recognise verbs. `kinds` holds every
 * effect the user may have asked for, `requested` those they surely did and a
 * receipt can show; a picture is shown with the answer itself. Null while the
 * rules decide. They also do for a goal that holds more than the words that
 * were read, and where a request was denied or could not be read.
 */
export function requestedDelivery(interpretation, goal) {
  const read = familyReading(interpretation, 'delivery');
  if (!read || interpretation.text !== goal || read.clipped || read.effectsComplete === false || read.effects.some(row => !row.verified || row.denied)) return null;
  return {
    kinds: [...new Set(possibleEffects(read).map(row => row.kind))],
    requested: [...new Set(requestedEffects(read).map(row => row.kind))].filter(kind => kind !== 'generate_media'),
  };
}
