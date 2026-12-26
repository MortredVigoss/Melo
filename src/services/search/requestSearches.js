// Which web searches one model request carries. Melo has a search of its own, and so may the connection. Both are
// called `web_search`, and a model that was shown the two while Melo's own could not run kept calling that one
// until the turn was stopped (2026-12-26). The conversation, a member and a skill decide it the same way.
import { hostedSearchReceipt } from '../../../shared/agent/hostedSearch.js';
import { ownSearchRefused } from './engineRefusals.js';

/**
 * `hosted`: what is known of the connection's search (hostedSearchCapability.js). One that was seen to work is
 * offered beside Melo's own unless `standInOnly`; one that nobody tested serves only while the engines refuse this
 * computer. `ownPutAway`: Melo's search cannot run now and the other one is there.
 */
export function requestSearches({ hosted = 'unknown', standInOnly = false } = {}) {
  const refused = ownSearchRefused();
  const connection = hosted === 'verified' && !standInOnly || hosted !== 'unknown' && refused;
  return { connection, ownPutAway: connection && refused };
}

/**
 * The results of a round as the model reads them. Both searches have one name: after "web_search could not run" a
 * model took the one that stood in for the same broken tool and never asked it. So the result says it has changed.
 */
export const announceStandIn = (results, { ownPutAway }) => !ownPutAway ? results : results.map(row =>
  row.result?.ok === true || row.result?.error !== 'SEARCH_REFUSED' ? row : { ...row, result: { ...row.result,
    output: 'This search did not run: the search engines take this computer for a robot. `web_search` has been replaced: from now on it is the search that the provider of this model runs. That one works. Search again with it.' } });

/** A finished search of the connection with its sources, as an observation of the turn. Null when there was none. */
export function hostedObservation(rawReply, id) {
  const items = (rawReply?.responseItems || []).filter(item => ['message', 'web_search_call'].includes(item?.type));
  const receipt = hostedSearchReceipt({ items, text: rawReply?.text });
  if (!receipt.verified || !receipt.sources.length) return null;
  return { id, name: 'native_web_search', status: 'completed', output: receipt.evidence + '\n' + receipt.answer,
    sources: receipt.sources.map(source => ({ ...source, reading: 'provider', text: rawReply?.text || '' })) };
}
