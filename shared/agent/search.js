import { extractTextUrls } from './media/textUrls.js';
import { continuedRequest } from './retrieval/continuation.js';
import { requestAllowsTool } from './retrieval/requestPolicy.js';
import { interpretedLimits } from './interpretation/limits.js';
import { normalizeRuntimeConfig } from './tools.js';

// What this host can do for the turn, stated as facts: which tools there are,
// what serves a search and which limits the user has set. What the user wants
// is for the answering model to understand. Until 2026-12-26 patterns over the
// words of a message chose a route here ("open", "find", "why did …"). They
// sent ordinary questions to the phone screen, or left them without a search
// (docs/agent-simplify-20261226.md).
const CAPABILITIES = 'The tools defined in this request are what you can use now; an earlier message that says otherwise is out of date. Understand from the whole conversation what the user means, short follow-ups and retries included. What the user rules out stays ruled out until they lift it. Do not repeat an action that has succeeded.';
const LOOKING_UP = 'Look up what is current, specific or checkable before you state it. One reliable source that answers directly is enough; open a page when the search result does not settle the point, and name the sources you used. A failed search is not a result: say so, and never invent what it might have shown.';
const PHONE = name => `Use ${name} only for what the user wants done on the phone, never as a substitute for a failed search.`;

const PHONE_TOOLS = ['phone_use', 'phone_action'];
const RECENT_MESSAGES = 8, MAX_URLS = 32;

export function resolvedRequestGoal(text = '', messages = [], interpretation = null) {
  return continuedRequest(text, messages, interpretation)?.task || text;
}

/** Addresses this stretch of the conversation contains, the newest first. A page tool may open them without a search. */
function conversationUrls(text, messages) {
  const rows = messages.slice(-RECENT_MESSAGES).filter(row => ['user', 'assistant'].includes(row?.role) && typeof row.content === 'string');
  return [...new Set([text, ...rows.map(row => row.content).reverse()].flatMap(extractTextUrls))].slice(0, MAX_URLS);
}

/** What serves a search here, or why nothing does. */
function searchService({ search, granted, runs, capabilities }) {
  if (!granted) return { reason: 'SEARCH_NOT_GRANTED' };
  if (capabilities.hostedSearch === 'verified') return { backend: 'hosted' };
  if (runs && search.backend === 'http' && search.endpoint) return { backend: 'http' };
  if (runs && capabilities.browserSearch === true && search.browserFallback) return { backend: 'browser' };
  return { reason: 'SEARCH_UNAVAILABLE' };
}

/** `capabilities` and `config` are snapshots of the host; this module does no IO. */
export function planRequest({ text = '', messages = [], capabilities = {}, config = {}, interpretation = null } = {}) {
  const limits = interpretedLimits(interpretation), runtime = normalizeRuntimeConfig(config);
  const executors = new Set(capabilities.executors || []), grants = new Set(capabilities.grants || []);
  const available = name => executors.has(name) && grants.has(name) && requestAllowsTool(name, limits);
  const network = { searchForbidden: limits.searchForbidden === true, fetchForbidden: limits.fetchForbidden === true };
  const service = network.searchForbidden ? { reason: 'SEARCH_FORBIDDEN' } : searchService({ search: runtime.search, granted: grants.has('web_search'), runs: available('web_search'), capabilities });
  // The connection's own search may serve while the search of this device is set up as well.
  const ownSearch = runtime.search.backend === 'http' && Boolean(runtime.search.endpoint) || capabilities.browserSearch === true && Boolean(runtime.search.browserFallback);
  const phone = PHONE_TOOLS.find(available);
  const availableTools = [
    ...(available('fetch_url') ? ['fetch_url'] : []),
    ...(ownSearch && available('web_search') ? ['web_search'] : []),
    ...(available('board_skill_search') && runtime.board.endpoint ? ['board_skill_search', 'board_skill_get'] : []),
    ...(phone ? [phone] : []),
  ];
  const continued = continuedRequest(text, messages, interpretation), connectionSearch = !network.searchForbidden && grants.has('web_search');
  return {
    backend: service.backend || null, ...(service.reason ? { reason: service.reason } : {}),
    urls: network.fetchForbidden ? [] : conversationUrls(text, messages), network, toolsForbidden: limits.toolsForbidden === true,
    ...(continued ? { resolvedGoal: continued.task } : {}),
    instructions: [CAPABILITIES,
      service.backend ? LOOKING_UP : '',
      service.reason && !network.searchForbidden ? `Nothing can search the web here (${service.reason}). When an answer needs current or specific public facts, say that you could not look them up; never invent them.` : '',
      phone ? PHONE(phone) : '',
      continued ? 'The user resumes this earlier task with the tools of this request:\n' + continued.task : ''].filter(Boolean).join('\n'),
    availableTools,
    nativeSearchAvailable: connectionSearch && capabilities.hostedSearch === 'verified',
    // The connection has a search of its own that nobody has tested. The host turns to it when its own search is refused.
    nativeSearchFallback: connectionSearch && capabilities.hostedSearch === 'builtin',
  };
}
