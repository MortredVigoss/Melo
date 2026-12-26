// An approval plan ends the turn before the model sees it. Only text in a fixed
// form takes this shortcut: a slash command, or a connector tool addressed by
// its exact name. A sentence about a command is for the model, which runs it
// through the regular permission-checked tool loop.
import { agentUsesTool } from '../../domain/agent/agentTools.js';
import { COMMAND_TEMPLATES } from '../command/commandTemplates.js';
import { requestAllowsTool } from '../../../shared/agent/retrieval/requestPolicy.js';

const commandAction = ({ templateId, title, query, chat }) => ({
  kind: 'command',
  requiresApproval: true,
  title,
  description: query ? `Queue approval to search the workspace for "${query}".` : `Queue approval to run ${title.toLowerCase()} for this chat.`,
  payload: { templateId, query, projectId: chat?.projectId || null },
});

/** `/<template id> [query]` names a command template in any language. */
function planSlashCommand({ latestUserMessage: raw, activeAgentProfile, chat }) {
  const [, templateId = '', rest = ''] = /^\/([a-z][a-z0-9-]*)(?:\s+(.+))?$/iu.exec(raw) || [];
  const template = COMMAND_TEMPLATES.find(entry => entry.id === templateId.toLowerCase());
  if (!template || !agentUsesTool(activeAgentProfile, 'local-command')) return null;
  // Text the template has no place for, or a missing term, is for the model to sort out.
  if (Boolean(rest) !== Boolean(template.requiresInput) || rest.startsWith('-')) return null;
  return commandAction({ templateId: template.id, title: template.label, query: rest.trim(), chat });
}

// Compare literal names at the requested position. Punctuation in ids is
// significant (docs.search, docs_search, search and search_v2 differ).
function afterName(text, name, connectorPrefix = false) {
  if (!name || !text.toLowerCase().startsWith(name.toLowerCase())) return null;
  const tail = text.slice(name.length);
  if (connectorPrefix && /^\s*[/:：的]/u.test(tail)) return tail.replace(/^\s*[/:：的]\s*/u, '');
  return /^(?:$|[\s,，。！？!{]|[.](?:\s|$))/u.test(tail) ? tail.trim() : null;
}

function planExternalConnectorAction({ latestUserMessage: raw, activeAgentProfile, agentConnectors, chat }) {
  if (!agentConnectors.length || !agentUsesTool(activeAgentProfile, 'external-connectors')) return null;
  const verb = raw.match(/^(?:(?:please|can you|could you|would you)\s+)*(?:run|execute|invoke|call|use)\s+|^(?:(?:请|麻烦|帮我)\s*)*(?:运行|执行|调用|使用)\s*/iu);
  if (!verb) return null;
  const target = raw.slice(verb[0].length);
  const matches = [];
  for (const connector of agentConnectors) {
    if (connector.type !== 'external-mcp' || !connector.enabled) continue;
    const prefix = afterName(target, connector.name, true);
    for (const tool of connector.manifest?.tools || []) {
      let rest = prefix === null ? null : afterName(prefix, tool.name);
      if (rest === null) {
        rest = afterName(target, tool.name);
        if (rest === null) continue;
        const suffix = rest.match(/^(?:on|via|using)\s+/iu);
        if (suffix) {
          rest = afterName(rest.slice(suffix[0].length), connector.name);
          if (rest === null) continue;
        } else {
          // Bare generic words ("use search") are not connector addresses.
          if (!/(?:call|invoke|调用)\s*$/iu.test(verb[0]) && !/[._:-]/u.test(tool.name)) continue;
          if (rest && !/^(?:\{|[.!。！]$)/u.test(rest)) continue;
        }
      }
      matches.push({ connector, tool, rest });
    }
  }
  if (matches.length !== 1) return null;
  const [{ connector, tool, rest }] = matches;
  let input = { query: rest || raw };
  if (rest.startsWith('{')) {
    try { input = JSON.parse(rest); } catch { return null; }
  }
  return {
    kind: 'external-tool',
    requiresApproval: true,
    title: `Run ${connector.name} / ${tool.name}`,
    description: `Queue approval to run ${tool.name} on ${connector.name}.`,
    payload: { connectorId: connector.id, toolName: tool.name, input, projectId: chat?.projectId || null },
  };
}

export function planChatGraphAction({
  latestUserMessage = '',
  activeAgentProfile,
  agentConnectors = [],
  chat,
  requestToolPolicy = {},
}) {
  const raw = String(latestUserMessage || '').trim();
  if (requestToolPolicy.toolsForbidden || requestToolPolicy.localToolsForbidden || !requestAllowsTool('bash', requestToolPolicy)) return null;
  const request = { latestUserMessage: raw, activeAgentProfile, agentConnectors, chat };
  return planSlashCommand(request) || planExternalConnectorAction(request);
}

export function buildApprovalResponse(plannedAction, approval) {
  const label =
    plannedAction.kind === 'external-tool' ? 'connector tool' : 'local action';
  return [
    `I prepared a ${label} request for this thread.`,
    `Title: ${approval.title}`,
    approval.description ? approval.description : '',
    'Open the approval queue and approve it when you want Melo to execute it.',
  ]
    .filter(Boolean)
    .join('\n\n');
}
