import { normalizeRuntimeConfig } from './tools.js';
import { extractTextUrls } from './media/textUrls.js';

// Model-driven capability snapshot: no keyword routing, never strip tools via regex.
// Tools are gated solely by explicit grants, available executors, and valid runtime config.

export function actionEvidence() {
  return { ok: true };
}

export function resolvedRequestGoal(text = '') {
  return String(text || '');
}

export function planRequest(request = {}) {
  const { text = '', messages = [], capabilities = {}, config = {} } = request;
  const runtime = normalizeRuntimeConfig(config);
  const grants = new Set(capabilities.grants || []);
  const executors = new Set(capabilities.executors || []);
  const available = name => grants.has(name) && executors.has(name);
  const searchBackend = (runtime.search.backend === 'http' && !!runtime.search.endpoint) ||
    (capabilities.browserSearch === true && runtime.search.browserFallback);
  const boardReady = !!runtime.board.endpoint;

  const availableTools = [];
  const push = name => { if (!availableTools.includes(name)) availableTools.push(name); };

  if (available('web_search') && searchBackend) push('web_search');
  if (available('fetch_url')) push('fetch_url');
  if (available('board_skill_search') && boardReady) push('board_skill_search');
  if (available('board_skill_get') && boardReady) push('board_skill_get');
  if (available('phone_action')) push('phone_action');
  else if (available('phone_use')) push('phone_use');

  // Preserve any additional explicitly granted + executable tools (e.g. MCP, browser_*).
  for (const name of executors) {
    if (!grants.has(name)) continue;
    if (['web_search', 'fetch_url', 'board_skill_search', 'board_skill_get', 'phone_action', 'phone_use'].includes(name)) continue;
    push(name);
  }

  // Pure URL extraction for the fetch_url allowlist (never keyword routing).
  let urls = extractTextUrls(text);
  if (!urls.length && Array.isArray(messages) && messages.length) {
    urls = [...new Set(messages.slice(-8).flatMap(m => typeof m?.content === 'string' ? extractTextUrls(m.content) : []))].slice(0, 8);
  }

  const nativeSearchAvailable = capabilities.hostedSearch === 'verified' && grants.has('web_search');
  const backend = nativeSearchAvailable ? 'hosted' : (searchBackend ? (runtime.search.backend === 'http' ? 'http' : 'browser') : null);

  return {
    route: 'auto',
    reason: 'model-driven',
    tools: [...availableTools],
    availableTools,
    requiredTools: [],
    suggestedRequiredTools: [],
    toolDependencies: {},
    suggestedDependencies: {},
    backend,
    urls,
    network: { searchForbidden: false, fetchForbidden: false },
    instructions: '',
    nativeSearchAvailable,
    toolsForbidden: false,
    resolvedGoal: String(text || ''),
  };
}
