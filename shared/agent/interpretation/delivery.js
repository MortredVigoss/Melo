import { requestedEffects } from './parse.js';
import { familyReading, readingDecides } from './reading.js';

/**
 * What the words of the user surely ask to be carried out and a receipt can show, kept with the goal so that
 * the host can tell when no tool has tried it. A picture is shown with the answer itself. Null while the rules
 * decide, and for a goal with words of an earlier message, which no reading has seen. A reading that does not
 * settle what was asked for names nothing: then nothing is demanded.
 */
export function requestedDelivery(interpretation, goal) {
  if (!readingDecides(interpretation, 'delivery')) return null;
  const read = familyReading(interpretation, 'delivery');
  if (interpretation.text !== goal) return null;
  if (read.clipped || read.effectsComplete === false) return { requested: [] };
  return { requested: [...new Set(requestedEffects(read).map(row => row.kind))].filter(kind => kind !== 'generate_media') };
}
