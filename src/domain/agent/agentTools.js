import { hasCapability } from './capabilities.js';
import { parseMcpToolId } from '../../mcp/toolId.js';

// ─── Agent tool whitelist + skill/connector filter helpers ───────────────────
// Each agent profile carries an optional `tools` array (subset of the fixed
// tool options below) plus optional per-agent `enabledSkillIds` /
// `enabledConnectorIds` whitelists. These helpers translate those fields
// into "what the agent is allowed to see" for connectors, skills, and
// prompts.
//
// This module owns:
//   - AGENT_TOOL_OPTIONS / DEFAULT_AGENT_TOOL_IDS / AGENT_TOOL_IDS —
//     canonical fixed list of tool IDs an agent can opt in/out of.
//   - normalizeAgentTools(tools) — accept array or comma string, dedupe +
//     filter to known IDs, fall back to all defaults when empty/invalid.
//   - summarizeAgentTools(toolIds) — hydrate normalized IDs with
//     label/description from AGENT_TOOL_OPTIONS (UI + prompt metadata).
//   - agentUsesTool(profile, toolId) — convenience membership check.
//   - normalizeIdWhitelist(value) — null (no restriction) | string[]
//     (explicit, possibly empty) for enabledSkillIds/enabledConnectorIds.
//   - filterConnectorsForAgent(connectors, profile) — apply both the
//     tool-whitelist and the per-agent connector whitelist.
//   - filterSkillsForAgent(skills, profile) — same, but on skills; also
//     enforces the reverse skill-side `allowedAgentIds` scoping.
//
// Extracted from desktopStore.js in the Phase 9k refactor (see
// _refactor-backup/REFACTOR_PLAN.md). Pure module.

export const AGENT_TOOL_OPTIONS = [
  {
    id: 'projects',
    label: 'Projects',
    description: 'Use project summary, workspace path, and project instructions.',
  },
  {
    id: 'artifacts',
    label: 'Artifacts',
    description: 'Use saved artifacts and durable outputs from the current project.',
  },
  {
    id: 'local-files',
    label: 'Local files',
    description: 'Use selected files and workspace structure in prompts and code context.',
  },
  {
    id: 'local-command',
    label: 'Local command',
    description: 'Use recent command output and command-run context.',
  },
  {
    id: 'external-connectors',
    label: 'External connectors',
    description: 'Use runtime connector context, tools, prompts, and resources.',
  },
  {
    id: 'skills',
    label: 'Skills',
    description: 'Apply enabled Melo skills and workflow hints.',
  },
  {
    id: 'search',
    label: 'Search',
    description: 'Use search-oriented recall and retrieval behavior.',
  },
];

export const DEFAULT_AGENT_TOOL_IDS = AGENT_TOOL_OPTIONS.map(tool => tool.id);
const AGENT_TOOL_IDS = new Set(DEFAULT_AGENT_TOOL_IDS);

export function normalizeAgentTools(tools) {
  if (Array.isArray(tools)) {
    const normalized = [...new Set(
      tools
        .map(value => String(value || '').trim())
        .filter(value => AGENT_TOOL_IDS.has(value)),
    )];
    if (normalized.length) {
      return normalized;
    }
  }

  if (typeof tools === 'string' && tools.trim()) {
    const normalized = [...new Set(
      tools
        .split(',')
        .map(value => value.trim())
        .filter(value => AGENT_TOOL_IDS.has(value)),
    )];
    if (normalized.length) {
      return normalized;
    }
  }

  return [...DEFAULT_AGENT_TOOL_IDS];
}

export function summarizeAgentTools(toolIds = []) {
  return normalizeAgentTools(toolIds).map(toolId => {
    const option = AGENT_TOOL_OPTIONS.find(item => item.id === toolId);
    return {
      id: toolId,
      label: option?.label || toolId,
      description: option?.description || '',
    };
  });
}

export function agentUsesTool(profile, toolId) {
  if (profile?.capabilities) {
    const keys={'local-files':'readFiles','local-command':'runCommands',search:'network'};
    if (keys[toolId]) return hasCapability(profile.capabilities,keys[toolId]);
    if (toolId==='projects') return profile.contextSources?.projects!==false;
    if (toolId==='artifacts') return profile.contextSources?.knowledge!==false;
    if (toolId==='skills') return profile.capabilities.skills.length>0;
    if (toolId==='external-connectors') return profile.capabilities.connectors.length>0||profile.capabilities.mcpServers.length>0;
  }
  return normalizeAgentTools(profile?.tools).includes(toolId);
}

// Normalizes a per-agent skill/connector ID whitelist.
// Returns null (no per-agent restriction) or a string[] (explicit whitelist, may be empty).
export function normalizeIdWhitelist(value) {
  if (!Array.isArray(value)) return null;
  return value.map(v => String(v || '').trim()).filter(Boolean);
}

// Normalizes the per-agent MCP server whitelist.  Unlike connectors / skills
// where `null` means "no restriction", MCP defaults to **deny all** —
// missing / invalid input returns an empty array, an explicit `null` also
// returns an empty array.  Stdio MCP servers run arbitrary local processes
// (file IO, network, exec), so the user's audit said: every agent must
// opt-in to each server explicitly, no implicit trust.
export function normalizeMcpServerWhitelist(value) {
  if (!Array.isArray(value)) return [];
  return value.map(v => String(v || '').trim()).filter(Boolean);
}

/**
 * Filter the global tool registry's MCP-prefixed tools (`mcp:<server>:<tool>`)
 * down to only those whose server id appears in the agent's whitelist.
 * Non-MCP tools are returned untouched.
 *
 * Routes through `parseMcpToolId` rather than `split(':')[1]`.  Codex
 * 2026-04-28 audit caught the substring split: a server named
 * `safe:evil` would have produced `mcp:safe:evil:<tool>` whose
 * second segment is `safe`, so an agent authorised for `safe`
 * silently inherited access to `safe:evil`.  Routing through
 * `parseMcpToolId` (which enforces `[A-Za-z0-9_-]+` on the server
 * segment) makes that smuggling impossible: an illegal server id
 * is dropped at parse time, and the canonical writer
 * (`formatMcpToolId`) refuses to produce ambiguous prefixes in
 * the first place.
 *
 * @param {Array<{id: string}>} tools — anything from getAllTools()
 * @param {Object|null|undefined} profile — agent profile with optional
 *        enabledMcpServerIds field (defaults to deny-all when missing)
 * @returns {Array} filtered tools
 */
export function filterMcpToolsForAgent(tools, profile) {
  const whitelist = new Set(profile?.capabilities?.mcpServers || normalizeMcpServerWhitelist(profile?.enabledMcpServerIds));
  return (Array.isArray(tools) ? tools : []).filter(tool => {
    const id = tool?.id || '';
    if (!id.startsWith('mcp:')) return true;
    const parsed = parseMcpToolId(id);
    if (!parsed) return false; // malformed mcp tool id — never authorise
    return whitelist.has(parsed.server);
  });
}

export function filterConnectorsForAgent(connectors, profile) {
  const allowedToolIds = new Set(normalizeAgentTools(profile?.tools));
  // Per-agent external-connector whitelist (null = allow all external connectors that pass tool check)
  const allowedConnectorIds = normalizeIdWhitelist(profile?.enabledConnectorIds);
  return connectors.filter(connector => {
    if (connector.type === 'external-mcp') {
      if (profile?.capabilities) return profile.capabilities.connectors.includes(connector.id);
      if (!allowedToolIds.has('external-connectors')) return false;
      if (allowedConnectorIds !== null && !allowedConnectorIds.includes(connector.id)) return false;
      return true;
    }
    if (connector.id === 'projects') {
      return profile?.contextSources?.projects !== false;
    }
    if (connector.id === 'artifacts') {
      return profile?.contextSources?.knowledge !== false && (profile?.capabilities || allowedToolIds.has('artifacts'));
    }
    if (connector.id === 'local-files') {
      return agentUsesTool(profile,'local-files');
    }
    if (connector.id === 'local-command') {
      return agentUsesTool(profile,'local-command');
    }
    return true;
  });
}

// Returns only the skills this agent is allowed to use.
// Two filter gates apply in sequence:
//   1. The agent side: its capability set's skill whitelist (the editor's
//      技能白名单); profiles not yet migrated use the legacy enabledSkillIds.
//   2. Skill's allowedAgentIds — if set, the current agent id must be in
//      that list (opt-in scoping from the skill side). A null/empty
//      allowedAgentIds means the skill is global.
export function filterSkillsForAgent(skills, profile) {
  if (!agentUsesTool(profile, 'skills')) return [];
  // Like MCP servers and connectors, a capability set is the only authority:
  // a stale legacy `enabledSkillIds: []` used to hide every skill the editor
  // showed as ticked (user report 2026-10-22).
  const profileSkillIds = profile?.capabilities ? null : normalizeIdWhitelist(profile?.enabledSkillIds);
  const agentId = profile?.id || null;
  return skills.filter(skill => {
    if (profile?.capabilities && !profile.capabilities.skills.includes(skill.id)) return false;
    if (profileSkillIds !== null && !profileSkillIds.includes(skill.id)) return false;
    if (Array.isArray(skill.allowedAgentIds) && skill.allowedAgentIds.length > 0) {
      if (!agentId || !skill.allowedAgentIds.includes(agentId)) return false;
    }
    return true;
  });
}
