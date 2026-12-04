// Only the current send owns a pose. Terminal events can precede the send's finally block.
export function conversationPose(state, chatId) {
  const phase = state.activeTurn?.phase;
  if (!state.sending || ['permission', 'finishing', 'complete', 'stopped', 'error'].includes(phase)) return '';
  if (state.streamingChatId && state.streamingChatId !== chatId) return 'work';
  if (phase === 'tools' || state.activeToolCalls.some(call => call.status === 'running')) return 'work';
  return ['submitting', 'waiting', 'thinking', 'checking'].includes(phase) ? 'think' : '';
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

let playback;

function stopPose() {
  if (!playback) return;
  const { media } = playback;
  playback = undefined;
  media.onload = media.onplaying = media.onerror = null;
  media.remove();
  if (media instanceof HTMLVideoElement) media.pause();
  media.removeAttribute('src');
  if (media instanceof HTMLVideoElement) media.load();
}

function startPose(pose, tier) {
  // WebKit can block muted media in the desktop shell. An animated image
  // preserves the transparent gesture there, including after a background send.
  const webkit = Boolean(window.webkit?.messageHandlers?.meloVoice) || navigator.vendor === 'Apple Computer, Inc.';
  const animatedImage = webkit || tier !== 'medium';
  const media = document.createElement(animatedImage ? 'img' : 'video');
  const player = { pose, tier, media, ready: false };
  const show = () => {
    if (playback !== player) return;
    player.ready = true;
    media.parentElement?.classList.add('showing-pose');
  };
  if (animatedImage) {
    media.alt = '';
    media.onload = show;
  } else {
    media.defaultMuted = media.muted = true;
    media.autoplay = media.loop = media.playsInline = true;
    media.disablePictureInPicture = true;
    media.onplaying = show;
  }
  media.onerror = () => {
    player.ready = false;
    media.parentElement?.classList.remove('showing-pose');
  };
  media.className = 'conversation-pose';
  const variant = tier === 'medium' ? '' : tier + '-';
  media.src = '/features/chat/media/pose-' + variant + pose + (animatedImage ? '.webp' : '.webm');
  return player;
}

// Workspace renders replace the thread DOM. Reattach the same media element so
// streaming updates preserve the current gesture and only one pose is decoded.
export function syncConversationPortrait() {
  const figure = document.querySelector('.conversation-figure[data-pose]');
  const tier = figure?.dataset.tier || 'medium';
  const pose = figure?.dataset.still !== 'true' && !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches
    ? figure?.dataset.pose || (tier === 'max' ? 'idle' : '') : '';
  if (pose !== playback?.pose || tier !== playback?.tier) stopPose();
  if (!pose) {
    figure?.classList.remove('showing-pose');
    return;
  }
  playback ??= startPose(pose, tier);
  const { media, ready } = playback;
  if (media.parentElement !== figure) figure.insertBefore(media, figure.querySelector('.star-orbit:not(.behind)'));
  figure.classList.toggle('showing-pose', ready);
  if (media instanceof HTMLVideoElement && media.paused && !media.error) {
    media.play().catch(() => { /* Keep the idle artwork if playback is blocked. */ });
  }
}
