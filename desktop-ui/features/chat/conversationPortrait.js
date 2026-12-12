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
// Use the conversation's actual viewport. Observe only wide content and
// open disclosures, with no layout reads in the scrolling path.
let watched, intersection, mutations;
function observeWideContent(figure) {
  const thread = figure?.closest?.('.chat-thread');
  const root = thread?.querySelector('.thread-scroll-region');
  if (watched === root || !globalThis.IntersectionObserver || !globalThis.MutationObserver) return;
  intersection?.disconnect();
  mutations?.disconnect();
  watched = root;
  if (!root) return;
  const targets = new Set(), visible = new Set();
  const update = () => thread.toggleAttribute('data-wide-visible', visible.size > 0);
  const observer = intersection = new IntersectionObserver(entries => {
    if (watched !== root) return;
    for (const entry of entries) {
      if (entry.isIntersecting && targets.has(entry.target)) visible.add(entry.target);
      else visible.delete(entry.target);
    }
    update();
  }, { root });
  const reconcile = () => {
    const next = new Set(root.querySelectorAll('pre,table,.live-record[open],.file-record[open]'));
    for (const el of targets) if (!next.has(el)) {
      observer.unobserve(el); targets.delete(el); visible.delete(el);
    }
    for (const el of next) if (!targets.has(el)) {
      targets.add(el); observer.observe(el);
    }
    update();
  };
  mutations = new MutationObserver(reconcile);
  mutations.observe(root, {childList:true,subtree:true,attributes:true,attributeFilter:['open']});
  reconcile();
}
let readingTimer;
export function syncConversationPortrait(nextPose) {
  clearTimeout(readingTimer);
  const figure = document.querySelector('.conversation-figure[data-pose]');
  observeWideContent(figure);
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
