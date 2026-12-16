import { normalizeCollaboration } from '../domain/agent/capabilities.js';
import { isRetiredAgentId } from '../shared/userAgents.js';

// Use the same topology check for the model's tool list and actual dispatch.
// Capability scope, approval and a target's migration status remain separate.
export function delegationTargetIds({ collaboration, agentId, agentProfiles, ancestry = [], depth = 0, maxDepth = 3 }) {
  const settings = normalizeCollaboration(collaboration);
  if (!settings.canDelegate || !agentProfiles || !Number.isInteger(depth) || depth < 0 ||
      !Number.isInteger(maxDepth) || depth >= Math.min(maxDepth, settings.maxDelegationDepth)) return [];
  const visited = new Set([...ancestry, agentId]);
  return settings.delegateTargets.filter(id => !visited.has(id) && !isRetiredAgentId(id) &&
    Object.hasOwn(agentProfiles, id) && agentProfiles[id]?.id === id);
}

// Keep the global registry unchanged across simultaneous conversations.
// Native calls see the enum. Text protocols render descriptions and examples.
export function scopeDelegationTools(tools, targets) {
  if (!targets.length) return tools.filter(tool => tool.id !== 'delegate');
  return tools.map(tool => {
    if (tool.id !== 'delegate') return tool;
    const schema = tool.parametersSchema;
    const agentId = { ...schema.properties.agentId, enum: [...targets],
      description: 'Choose an authorized Agent ID from ' + JSON.stringify(targets) };
    return { ...tool, parametersSchema: { ...schema, properties: { ...schema.properties, agentId } },
      examples: tool.examples?.map(example => ({ ...example, agentId: targets[0] })) };
  });
}
