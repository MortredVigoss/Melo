const readingHoldMs = 30_000;

// The saved answer's timestamp also survives switching chats or suspending the app.
export function portraitReadingUntil(message) {
  const finishedAt = message?.role === 'assistant' ? Date.parse(message.createdAt) : NaN;
  return Number.isFinite(finishedAt) ? finishedAt + readingHoldMs : 0;
}

export function conversationPose(state, chatId, readingUntil = 0, now = Date.now()) {
  const intent = state.portraitPoses?.[chatId];
  if (intent === 'input') return '';
  if (state.sending && state.streamingChatId === chatId) return intent === 'work' ? 'work' : 'think';
  return now < readingUntil ? 'work' : '';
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
let readingTimer;
export function syncConversationPortrait(nextPose) {
  clearTimeout(readingTimer);
  const figure = document.querySelector('.conversation-figure[data-pose]');
  if (!figure) return;
  if (typeof nextPose === 'string') {
    figure.dataset.pose = nextPose;
    delete figure.dataset.readingUntil;
  }
  const deadline = Number(figure.dataset.readingUntil);
  if (figure.dataset.pose === 'work' && deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) figure.dataset.pose = '';
    else readingTimer = setTimeout(syncConversationPortrait, Math.min(remaining, 2_147_483_647));
  }
  const { tier, pose } = figure.dataset;
  // Ultra uses three fixed pairs of locally bundled images. Never write a new
  // src to one half while the other half still represents a different pose.
  if (tier === 'max') return;
  const plate = figure.querySelector('.conversation-tier-still');
  const base = '/opening/pose-' + tier + '-' + (pose || 'idle');
  if (plate && (tier !== 'medium' || pose)) {
    if (plate.getAttribute('src') !== base + '.webp') plate.src = base + '.webp';
  }
}
