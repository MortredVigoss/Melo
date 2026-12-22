import { classifyLocalRequest } from '../../../../shared/agent/retrieval/intentRouter.js';
import { continuedRequest } from '../../../../shared/agent/retrieval/continuation.js';
import { publicLookupRequest } from '../../../../shared/agent/retrieval/publicLookupIntent.js';
import { initialTurnPolicy } from '../../../../shared/agent/turnAccess.js';
import { detectReplyLanguage } from '../../../../shared/agent/locale.js';
import { planRequest } from '../../../../shared/agent/search.js';
import { requestedFiles } from '../../../../shared/agent/evidence.js';
import { requestsEffect } from '../../../../shared/agent/interpretation/parse.js';
import { inferImageTask } from '../imageTask.js';

// The current rules expressed in the fields of an interpretation, one entry
// per comparable field. Used by shadow runs and by the offline evaluation;
// nothing here decides a turn.
const DEVICE_CATALOG = Object.freeze({ executors: ['phone_use', 'web_search', 'fetch_url'], grants: ['phone_use', 'web_search', 'fetch_url'], browserSearch: true });
const PICTURE = Object.freeze([{ role: 'user', content: [{ type: 'image_url', image_url: { url: '' } }] }]);
const FILE_KINDS = Object.freeze({ write: 'write', mkdir: 'write', edit: 'edit', delete: 'delete', move: 'move' });

const RULES = Object.freeze({
  intent({ text, messages }) {
    const intent = classifyLocalRequest(text, { contextMessages: messages });
    return { taskType: intent.taskType, risk: intent.riskLevel, replyLanguage: detectReplyLanguage(text) };
  },
  routing: ({ text, messages }) => ({ needsCurrentData: publicLookupRequest(text, messages) }),
  restrictions({ text, messages }) {
    const policy = initialTurnPolicy(text, messages);
    return { noTools: policy.toolsForbidden === true, noLocalTools: policy.localToolsForbidden === true,
      noNetwork: policy.fetchForbidden === true, noSearch: policy.searchForbidden === true, contextOnly: policy.contextOnly === true };
  },
  authorization({ text, messages, attachments }) {
    const plan = planRequest({ text, messages, capabilities: DEVICE_CATALOG });
    return { operateDevice: plan.route === 'phone' || plan.research?.navigate === true,
      generateMedia: ['generate', 'edit'].includes(inferImageTask(text, attachments?.current?.includes('image') ? PICTURE : [], null)?.action) };
  },
  continuation: ({ text, messages }) => ({ continuesPrevious: continuedRequest(text, messages) !== null }),
  delivery({ text }) {
    const files = new Set(requestedFiles(text).filter(row => !row.forbidden).map(row => FILE_KINDS[row.operation]).filter(Boolean));
    return Object.fromEntries(['write', 'edit', 'delete', 'move'].map(kind => [kind, files.has(kind)]));
  },
});

/** Some rules take seconds on a long paste, so callers bound the text and name the families they need. */
export function rulesView({ text = '', messages = [], attachments = {} } = {}, families = Object.keys(RULES)) {
  const turn = { text, attachments, messages: messages.map(row => ({ role: row?.role, content: row?.content })) };
  return Object.fromEntries(families.filter(family => RULES[family]).map(family => [family, RULES[family](turn)]));
}

/** The same fields read from an interpretation. A null field was unreadable and is not compared. */
export function interpretationView(value) {
  const limits = value.restrictions;
  // Limits imply one another exactly as in narrowTurnPolicy.
  const noNetwork = limits.noNetwork || limits.contextOnly || limits.noTools || limits.deniedCapabilities.includes('network');
  return {
    intent: { taskType: value.taskType, risk: value.risk, replyLanguage: value.replyLanguage },
    routing: { needsCurrentData: value.needsCurrentData },
    restrictions: { noTools: limits.noTools, noLocalTools: limits.noLocalTools, noNetwork, noSearch: noNetwork || limits.noSearch, contextOnly: limits.contextOnly },
    authorization: { operateDevice: requestsEffect(value, ['operate_device', 'navigate']), generateMedia: requestsEffect(value, 'generate_media') },
    continuation: { continuesPrevious: value.continuesPrevious, refersToPreviousAttachment: value.refersToPreviousAttachment },
    delivery: Object.fromEntries(['write', 'edit', 'delete', 'move'].map(kind => [kind, requestsEffect(value, kind)])),
  };
}

export function interpretationDifferences(rules, model) {
  const rows = [];
  for (const [family, fields] of Object.entries(rules)) {
    for (const [field, expected] of Object.entries(fields)) {
      const actual = model[family]?.[field];
      if (expected == null || actual == null || expected === actual) continue;
      rows.push({ family, field, rules: expected, model: actual });
    }
  }
  return rows;
}
