import { loadConfig, saveConfig, withConfigLock } from '../../config.js';
import { LONGEST_CALL, SHORTEST_CALL, callSeconds } from '../../mcp/callTime.js';
import { shippedConnector } from '../../../shared/agent/media/connectorTraits.js';
import { updateStateAtomically } from '../../state/stateStore.js';
import { normalizeAgentProfiles } from '../../state/agentProfiles.js';
import { isUserFacingAgent, userFacingAgents } from '../../shared/userAgents.js';

/** A list of Agent ids as the page sends it, or null when it is not one. */
export const agentIdList = value => Array.isArray(value) && value.length <= 500 && value.every(id => typeof id === 'string' && id.length > 0 && id.length <= 200) ? [...new Set(value)] : null;

// A migrated profile is decided by its capabilities, one from before them by the older list (domain/agent/agentTools.js).
const serversOf = profile => profile?.capabilities?.mcpServers || profile?.enabledMcpServerIds || [];

/** What the settings page shows: the Agents a list offers, and per server who may use it. */
export function mcpAccess(state) {
  const profiles = Object.entries(normalizeAgentProfiles(state.agentProfiles));
  const projects = Object.entries(state.projectAgentOverrides || {}).map(([id, overrides]) => ({ overrides: Object.entries(overrides || {}),
    name: (state.projects || []).find(project => project.id === id)?.name || id }));
  return {
    agents: userFacingAgents(profiles.map(([id, profile]) => ({ id, name: profile.name || id, offline: profile.capabilities?.network === false }))),
    of(serverId, config) {
      const agentIds = profiles.filter(([, profile]) => serversOf(profile).includes(serverId)).map(([id]) => id);
      // A project with a list of its own for an Agent only narrows it, so adding the server here does not reach there.
      const narrowed = ([agentId, override]) => agentIds.includes(agentId) && (override?.capabilities || override?.enabledMcpServerIds !== undefined) && !serversOf(override).includes(serverId);
      return { agentIds, needsNetwork: Boolean(config?.url || config?.network === true || shippedConnector(serverId)),
        narrowedProjects: projects.filter(project => project.overrides.some(narrowed)).map(project => project.name) };
    },
  };
}

/**
 * Which Agents may use one MCP server: of those the page lists, exactly the ticked ones. Everything else about an
 * Agent stays as it is, and so do the Agents no list offers any more and the narrower lists of projects.
 * @returns {Promise<string[]>} the ids of the Agents that may use it now
 */
export async function setMcpServerAgents(serverId, agentIds) {
  const chosen = new Set(agentIds);
  const committed = await updateStateAtomically(state => {
    state.agentProfiles = Object.fromEntries(Object.entries(normalizeAgentProfiles(state.agentProfiles)).map(([agentId, profile]) => {
      if (!isUserFacingAgent({ id: agentId })) return [agentId, profile];
      const next = ids => [...(ids || []).filter(id => id !== serverId), ...(chosen.has(agentId) ? [serverId] : [])];
      return [agentId, { ...profile, enabledMcpServerIds: next(profile.enabledMcpServerIds),
        ...(profile.capabilities ? { capabilities: { ...profile.capabilities, mcpServers: next(profile.capabilities.mcpServers) } } : {}) }];
    }));
    return state;
  });
  return mcpAccess(committed).of(serverId).agentIds;
}

/** Saves how long one call of a server from config.json may stay silent. False: no such server, or not a time. */
export function saveMcpCallTime(serverId, seconds) {
  if (!Number.isInteger(seconds) || seconds < SHORTEST_CALL || seconds > LONGEST_CALL) return Promise.resolve(false);
  return withConfigLock(async () => {
    const config = await loadConfig(), server = Object.hasOwn(config.mcpServers || {}, serverId) && config.mcpServers[serverId];
    if (!server) return false;
    if (callSeconds(server) !== seconds) await saveConfig({ ...config, mcpServers: { ...config.mcpServers, [serverId]: { ...server, timeoutSeconds: seconds } } });
    return true;
  });
}
