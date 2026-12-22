// An approval plan ends the turn before the model sees it. Only take this
// shortcut for an unambiguous target the template can actually represent.
// Everything else continues through the regular permission-checked tool loop.
import { agentUsesTool } from '../../domain/agent/agentTools.js';
import { COMMAND_TEMPLATES } from '../command/commandTemplates.js';
import { readingDecides } from '../../../shared/agent/interpretation/reading.js';
import { getRequestNetworkPolicy, isExplicitActionRequest, isExplicitLocalSearch, maskQuotedText, requestAllowsTool } from '../../retrieval/requestPolicy.js';

const QUOTE_PAIRS = new Map(['""', "''", '\x60\x60', '“”', '‘’', '「」', '『』'].map(pair => [...pair]));
function quotedArgument(text) {
  const end = QUOTE_PAIRS.get(text[0]);
  return end && text.indexOf(end, 1) === text.length - 1 ? text.slice(1, -1) : null;
}

function extractSearchQueryFromMessage(raw) {
  const action = maskQuotedText(raw).match(/\b(?:search|find|grep|ripgrep|rg)\b|搜索|查找|检索/iu);
  if (!action) return '';
  const cli = /^(?:rg|grep|ripgrep)$/iu.test(action[0]);
  let tail = raw.slice(action.index + action[0].length).trim().replace(/[。.!！?？]+$/u, '').trim();
  if (!cli) {
    tail = tail.replace(/^(?:(?:the |this )?(?:workspace|repo(?:sitory)?|codebase|local files)\s+|(?:当前|这个|本地)?(?:工作区|仓库|代码库)\s*)/iu, '')
      .replace(/^for\s+/iu, '').replace(/\s+(?:in|within)\s+(?:the |this )?(?:workspace|repo(?:sitory)?|codebase)$/iu, '');
  }
  // A path, command flags or an extra step cannot be represented by the
  // single-query approval template. Keep quoted data (including negations).
  const quoted = quotedArgument(tail);
  if (quoted === null && (cli && /\s/u.test(tail)
    || /["“”'‘’\x60;\n|&]|然后|并且|再帮我|并(?:检查|修改|修复|替换)|\b(?:then|and (?:replace|edit|fix|change|run))\b/iu.test(tail))) return '';
  const query = (quoted ?? tail).trim();
  return !query.startsWith('-') && /[\p{L}\p{N}]/u.test(query) ? query : '';
}

const COMMAND_SPECS = [
  ['git-status', 'Run Git status', /^(?:git status|仓库状态|git 状态|当前分支)$/iu],
  ['npm-build', 'Run project build', /^(?:npm run build|run build|build the project|构建)$/iu],
  ['pwd', 'Show working directory', /^(?:pwd|working directory|workspace root|工作目录|根目录)$/iu],
  ['list-files', 'List workspace files', /^(?:ls|list files|show files|列出文件|文件列表)$/iu],
];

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

function planCommandAction({ latestUserMessage: raw, activeAgentProfile, chat }) {
  if (!agentUsesTool(activeAgentProfile, 'local-command')) return null;
  const commandText = raw.replace(/^(?:(?:please|can you|could you|would you)\s+)+|^(?:(?:请|麻烦|帮我)\s*)+/iu, '')
    .replace(/[。.!！]+$/u, '').trim();
  const target = commandText.replace(/^(?:run|execute|show|use)\s+|^(?:运行|执行|查看|显示|使用)\s*/iu, '');
  const quoted = /^(?:run\s+|execute\s+|运行|执行)/iu.test(commandText) ? quotedArgument(target) : null;
  // Only the current workspace is implicit in the approval. Keep all other
  // paths, flags, quoted operands and trailing instructions intact.
  const workspaceStatus = /^(?:run|execute)[ \t]+(git status)[ \t]+(?:for|in)[ \t]+this workspace$/iu.exec(commandText);
  const command = (workspaceStatus?.[1] ?? quoted ?? target).trim();
  let spec = COMMAND_SPECS.find(([, , pattern]) => pattern.test(commandText) || pattern.test(command));
  let query = '';
  if (!spec && isExplicitLocalSearch(raw)) {
    query = extractSearchQueryFromMessage(raw);
    if (query) spec = ['search-text', 'Search workspace text'];
  }
  if (!spec) return null;
  const [templateId, title] = spec;
  return commandAction({ templateId, title, query, chat });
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
  requestToolPolicy,
  interpretation = null,
}) {
  const raw = String(latestUserMessage || '').trim();
  const policy = requestToolPolicy || getRequestNetworkPolicy(raw);
  if (policy.toolsForbidden || policy.localToolsForbidden || !requestAllowsTool('bash', policy)) return null;
  const request = { latestUserMessage: raw, activeAgentProfile, agentConnectors, chat };
  const named = planSlashCommand(request);
  if (named || !isExplicitActionRequest(raw)) return named;
  // A sentence about a command is left to the model, which can run it with its usual confirmation.
  return (readingDecides(interpretation, 'authorization') ? null : planCommandAction(request)) || planExternalConnectorAction(request);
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
