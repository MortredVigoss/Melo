import { planRequest } from '../../shared/agent/search.js';

/** What serves this turn (shared/agent/search.js). Whether the connection can search is proven by its adapter, never inferred from a model name. */
export const buildSharedSearchPlan = ({ latestUserMessage = '', modelMessages = [], config = {}, capabilities = {}, interpretation = null } = {}) =>
  planRequest({ text: latestUserMessage, messages: modelMessages, config: config.agentRuntime, capabilities, interpretation });

export const buildSearchRoutingPrompt = plan => plan?.instructions ? '## Search Routing\n' + plan.instructions : '';
