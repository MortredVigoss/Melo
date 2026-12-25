// A search engine that takes this computer for a robot answers with a page that asks for proof. Melo does not
// answer such a page. It is no search result, and above all it is not "nothing found": until 2026-12-26 it was
// reported as an empty search, and the model went looking for other words.
//
// Asking again at once only makes the refusal last longer, so the engine is left alone for a while.
export const REFUSED_FOR_MS = 10 * 60_000;
export const SEARCH_ENGINES = Object.freeze(['google', 'duckduckgo']);
const until = new Map();

export function searchRefused(engine, page = '') {
  until.set(engine, Date.now() + REFUSED_FOR_MS);
  return Object.assign(new Error(`${engine} answered with a robot check instead of results${page ? ` (${page})` : ''}`), { code: 'SEARCH_REFUSED', engine });
}
/** Without a browser Google cannot be asked at all; what the other engine says then decides. */
export const engineMissing = engine => { until.set(engine, Date.now() + REFUSED_FOR_MS); };
export const refusing = engine => (until.get(engine) || 0) > Date.now();
/** Every engine this computer can ask refuses at the moment. */
export const ownSearchRefused = () => SEARCH_ENGINES.every(refusing);
export const clearRefusals = () => until.clear();
