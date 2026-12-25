// The thinking level of one conversation: what the composer shows, what the portrait shows, and what goes with
// the next request. The rules are shared with the server (src/shared/reasoningLevel.js).
import { conversationAgents, conversationReasoning } from '../../modelPresentation.js';
import { connectionAppearance } from './conversationPortrait.js';
import { getBootstrap, newChatSelection } from './context.js';
import { chatState } from './state.js';

const answering = chat => chatState.sending && Boolean(chat) && chatState.streamingChatId === chat.id;

/** `chat` is a conversation or its row in the list; without one, the next new conversation. */
export function chatReasoning(chat) {
  const data = getBootstrap(), config = data?.settings?.config || {}, fresh = newChatSelection();
  const { modelSelection: selection, reasoningChoice: choice, projectId = null } = chat || { modelSelection: fresh.model, reasoningChoice: fresh.reasoning, projectId: fresh.projectId };
  const agentId = (chat ? chat.agentId : fresh.agentId) || 'main';
  const agent = data ? conversationAgents(data, { overview: true, newProjectId: projectId, keepId: agentId }).find(row => row.id === agentId) : null;
  const connection = connectionAppearance(config, selection || {});
  const state = conversationReasoning({ config, agent, selection, choice });
  const key = JSON.stringify([connection.key, state.model, state.effort]);
  const report = chat && chatState.portraitReports?.[chat.id];
  const busy = answering(chat);
  // The level the last request really used wins while nothing about it has changed.
  const tier = (busy && chatState.activeTurn?.tier) || (report?.key === key && report.tier) || state.tier || connection.tier;
  return { state, key, tier, busy, shown: state.tier && tier };
}
