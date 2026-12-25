import { getRequestNetworkPolicy, requestUrls } from './requestPolicy.js';

import { publicLookupRequest } from './publicLookupIntent.js';
import { readFlag } from '../interpretation/reading.js';

// The adapter owns only backend eligibility and custom trigger configuration.
// Public intent and contextual follow-ups come from the same planner as HTTP.
const DEEP_RESEARCH_PATTERN = /(?:\b(?:deep research|research deeply|compare sources|multiple sources|source pack|citations?)\b|深度|详细调研|多来源|多个来源|横向对比|资料包|引用来源|来源对比)/iu;
const EXPLICIT_LOCAL_SEARCH_PATTERN = /(?:\b(?:local browser|melo search|browser search|use browser)\b|本地浏览器|用浏览器|用melo搜|用 melo 搜)/iu;
function normalizeMessageContent(content = '') {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';

  const parts = [];
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item);
    } else if (typeof item?.text === 'string') {
      parts.push(item.text);
    } else if (typeof item?.input_text === 'string') {
      parts.push(item.input_text);
    } else if (item?.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    } else if (item?.type === 'input_text' && typeof item.text === 'string') {
      parts.push(item.text);
    }
  }
  return parts.join(' ').trim();
}

export function createSearchRouter({ currentRequestContext }) {
  let extraWebSearchTriggers = [];

  function registerSearchTriggers(entries = []) {
    if (Array.isArray(entries)) extraWebSearchTriggers = entries.slice();
  }

  function clearSearchTriggers() {
    extraWebSearchTriggers = [];
  }

  function shouldUseNativeWebSearch(messagesOrText = [], { authMode = 'codex' } = {}) {
    if (authMode !== 'codex') return false;
    const messages = Array.isArray(messagesOrText) ? messagesOrText
      .filter(row => ['user', 'assistant'].includes(row?.role))
      .map(row => ({ role: row.role, content: normalizeMessageContent(row.content) })) : [];
    const last = messages.findLastIndex(row => row.role === 'user');
    const text = Array.isArray(messagesOrText) ? messages[last]?.content : String(messagesOrText || '').trim();
    if (!text || requestUrls(text).length) return false;
    const context = currentRequestContext();
    // A hosted search runs inside the request, so the user cannot be asked before it.
    if (context?.requestToolPolicy?.networkUnconfirmed) return false;
    const needed = context?.interpretation?.text === text ? readFlag(context.interpretation, 'routing', 'needsCurrentData') : null;
    if (needed !== null) return needed && !(context.requestToolPolicy || getRequestNetworkPolicy(text)).searchForbidden;
    const policy = getRequestNetworkPolicy(text);
    if (DEEP_RESEARCH_PATTERN.test(policy.instruction) || EXPLICIT_LOCAL_SEARCH_PATTERN.test(policy.instruction)) return false;
    const triggers = context ? context.config?.webSearchTriggers : extraWebSearchTriggers;
    return publicLookupRequest(text, messages.slice(0, last + 1), triggers, { minimumWeight: 3 });
  }

  return { registerSearchTriggers, clearSearchTriggers, shouldUseNativeWebSearch };
}
