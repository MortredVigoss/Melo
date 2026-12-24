import { possibleEffects, requestedEffects } from './parse.js';
import { familyReading, readingDecides } from './reading.js';

/**
 * What the words of the user ask to be carried out, kept with the goal so that
 * the check of the answer does not have to recognise verbs. `kinds` holds every
 * effect the user may have asked for, `requested` those they surely did and a
 * receipt can show; a picture is shown with the answer itself. Null while the
 * rules decide, and for a goal with words of an earlier message, which no
 * reading has seen. `unread` marks a reading that is missing or does not settle
 * what was asked for: then no file is demanded and none is reported as delivered.
 */
export function requestedDelivery(interpretation, goal) {
  if (!readingDecides(interpretation, 'delivery')) return null;
  const read = familyReading(interpretation, 'delivery');
  if (read && interpretation.text !== goal) return null;
  const kinds = [...new Set(possibleEffects(read).map(row => row.kind))];
  // An unproven request adds nothing when another one proves the same kind.
  if (!read || read.clipped || read.effectsComplete === false || read.effects.some(row => !kinds.includes(row.kind))) return { kinds: [], requested: [], unread: true };
  return {
    kinds,
    requested: [...new Set(requestedEffects(read).map(row => row.kind))].filter(kind => kind !== 'generate_media'),
  };
}
