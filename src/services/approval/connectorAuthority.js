import { serverText } from '../../shared/serverText.js';
import { createHash } from 'node:crypto';
import { hasCapability } from '../../domain/agent/capabilities.js';
import { filterConnectorsForAgent } from '../../domain/agent/agentTools.js';
import { normalizeExternalConnector } from '../../domain/connector/externalConnector.js';
import { effectiveAgentProfile } from '../../state/agentProfiles.js';

function changed() {
  throw Object.assign(new Error(serverText('connectorRetired')), {code:'CONNECTOR_CHANGED', statusCode:409});
}

// Match the actual target, not just a mutable connector ID. A health ping
// may update timestamps and status without changing the approved tool.
function connectorTarget(state, {connectorId,toolName}, manual) {
  const rows = state.externalConnectors.filter(item => item.id === connectorId);
  if (rows.length !== 1 || !Array.isArray(state.settings.enabledConnectorIds) || !state.settings.enabledConnectorIds.includes(connectorId)) {
    changed();
  }
  const connector = normalizeExternalConnector(rows[0]);
  if (!connector.endpoint) changed();
  const tools = connector.manifest.tools.filter(item => item.name === toolName);
  if (manual && !tools.length && !connector.manifest.tools.length && toolName) return {connector,tool:{name:toolName}};
  if (!toolName || tools.length !== 1) changed();
  return {connector, tool:tools[0]};
}

// Use the same projection for the digest and for the outgoing request.
// A workspace scanner's automatic first-file fallback was never selected.
function connectorContext(state, projectId, profile) {
  const project = projectId ? state.projects.find(p=>p.id===projectId) : null;
  if (projectId && (!project || project.deleted || project.deletedAt || project.archived)) {
    changed();
  }
  const includeProject = project && profile?.contextSources?.projects !== false;
  const includeFiles = includeProject && hasCapability(profile?.capabilities,'readFiles');
  return {
    activeMode:state.settings.activeMode || 'chat',
    project:includeProject ? {
      id:project.id, name:project.name, summary:project.summary,
      instructions:project.instructions, ...(includeFiles && {workspacePath:project.workspacePath}),
    } : null,
    selectedFilePath:includeFiles ? state.settings.selectedFilePath || null : null,
  };
}

function targetBinding(state, approval) {
  const { connector, tool } = connectorTarget(state, approval.payload,approval.manual);
  const chat = approval.chatId ? state.chats.find(c => c.id === approval.chatId) : null;
  if (approval.chatId && !chat) changed();
  if (chat && (chat.projectId || null) !== (approval.projectId || null)) {
    changed();
  }
  const agent = chat && (chat.agentId || 'main');
  const profile = chat && effectiveAgentProfile(state, agent, chat.projectId);
  if (chat) {
    if (!filterConnectorsForAgent([connector], profile).length ||
        (profile.capabilities && !hasCapability(profile.capabilities,'network'))) {
      changed();
    }
  }
  const context = connectorContext(state,approval.projectId,profile);
  // Include the unique approval id so the digest isn't a reusable account id.
  // Only this digest is persisted. Never send it to a connector or the client.
  const binding = createHash('sha256').update(JSON.stringify([
    'approval-v1',approval.id,approval.chatId,approval.projectId,agent,
    connector.id,connector.endpoint,connector.invokePath,
    connector.authToken,tool.id,tool.name,tool.description,approval.payload.input,
    context,
    ...(connector.authorizationRevision ? [connector.authorizationRevision] : []),
  ])).digest('hex');
  return {connector,binding,context};
}

export function bindConnectorApproval(state, approval) {
  if (approval.kind !== 'external-tool') return;
  approval.connectorBinding = targetBinding(state, approval).binding;
}

export function checkConnectorApproval(state, approval) {
  const {connector,binding,context} = targetBinding(state, approval);
  if (approval.connectorBinding !== binding) {
    changed();
  }
  return {connector,context};
}
