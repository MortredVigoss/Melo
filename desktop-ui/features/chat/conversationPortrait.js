// A typed draft takes precedence until submission. Reading belongs to this conversation.
export function conversationPose(state, chatId, hasSavedAnswer = false) {
  const intent = state.portraitPoses?.[chatId];
  if (intent === 'input') return '';
  if (intent === 'work') return 'work';
  if (state.sending && state.streamingChatId === chatId) return 'think';
  return hasSavedAnswer ? 'work' : '';
}

export function connectionAppearance(config = {}, selection = {}) {
  const id = selection?.profileId || selection?.portable?.connectionID || config.llmConnections?.activeId || '';
  const profile = config.llmConnections?.profiles?.find(item => item.id === id);
  const model = selection?.model || profile?.model || config.model || '';
  const capabilities = { ...profile?.modelMetadata?.[model], ...profile?.modelCapabilities?.[model] };
  const value = String(capabilities.defaultReasoningEffort ?? '').trim().toLowerCase();
  let tier = 'medium';
  if (['low','minimal','none','disabled'].includes(value)) tier = 'low';
  if (value === 'high') tier = 'high';
  if (['max','ultra','xhigh'].includes(value)) tier = 'max';
  return { tier, key: JSON.stringify([id, model, profile?.baseUrl ?? config.baseUrl, profile?.apiProtocol ?? config.apiProtocol, value]) };
}

// Change discrete artwork in place so typing never rebuilds the composer or moves its caret.
export function syncConversationPortrait(nextPose) {
  const figure = document.querySelector('.conversation-figure[data-pose]');
  if (!figure) return;
  if (typeof nextPose === 'string') figure.dataset.pose = nextPose;
  const { tier, pose } = figure.dataset;
  const plate = figure.querySelector('.conversation-tier-still');
  const rim = figure.querySelector('.conversation-pose-rim');
  const base = '/opening/pose-' + tier + '-' + (pose || 'idle');
  if (plate && (tier !== 'medium' || pose)) {
    if (plate.getAttribute('src') !== base + '.webp') plate.src = base + '.webp';
  }
  if (rim && rim.getAttribute('src') !== base + '-rim.webp') rim.src = base + '-rim.webp';
}
