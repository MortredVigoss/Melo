// Shared, read-only composer selectors. Neither renderer imports the controller.
import { getBootstrap, isOverview, activeChat, icon, toolPermissions } from './context.js';
import { chatState } from './state.js';
import { t } from '../../i18n.js';
import { VOICE_CALL_ENDPOINTS, voiceCallActive } from '../../voiceCall.js';

// Skills that match the current slash query, ranked: exact id match first,
// then prefix matches on id, then prefix matches on name, then substring
// matches. Only enabled skills participate (a disabled skill can't be
// invoked anyway, so including it would be misleading).
function slashPaletteMatches() {
  const all = getBootstrap()?.customize?.skills || [];
  const query = (chatState.slashPalette.query || '').toLowerCase();
  const pool = all.filter(s => s.enabled);
  if (!query) return pool.slice(0, 12);

  const scored = [];
  for (const skill of pool) {
    const id = String(skill.id || '').toLowerCase();
    const name = String(skill.name || '').toLowerCase();
    let score = 0;
    if (id === query) score = 100;
    else if (id.startsWith(query)) score = 80;
    else if (name.startsWith(query)) score = 60;
    else if (id.includes(query)) score = 40;
    else if (name.includes(query)) score = 20;
    if (score > 0) scored.push({ skill, score });
  }
  scored.sort((a, b) => b.score - a.score || a.skill.id.localeCompare(b.skill.id));
  return scored.slice(0, 12).map(s => s.skill);
}

function isPdfAttachment(attachment = {}) {
  const mimeType = String(attachment?.mimeType || '').toLowerCase();
  const fileName = String(attachment?.fileName || attachment?.title || attachment?.url || '');
  return mimeType.includes('pdf') || /\.pdf(?:\?|$)/i.test(fileName);
}

function attachmentIcon(kind, attachment = null) {
  if (attachment && isPdfAttachment(attachment)) return icon.file;
  switch (kind) {
    case 'image':
      return icon.image;
    case 'video':
      return icon.video;
    case 'audio':
      return icon.audio;
    case 'link':
    default:
      return icon.link;
  }
}

function attachmentLabel(attachment) {
  return attachment.title || attachment.fileName || t('附件');
}

const VOICE_CALL_ENDPOINT_KEY = 'melo-voice-call-endpoint';
export function voiceCallEndpoint() {
  try {
    const value = Number(localStorage.getItem(VOICE_CALL_ENDPOINT_KEY));
    return VOICE_CALL_ENDPOINTS.includes(value) ? value : 800;
  } catch { return 800; }
}

// A reply runs in one chat at a time. Anywhere else (another chat, or the new-chat page) the
// composer neither supplements nor stops a reply the user is not looking at.
export function replyRunsElsewhere() {
  return chatState.sending && Boolean(chatState.streamingChatId) && (isOverview() || chatState.streamingChatId !== activeChat()?.id);
}

// Whether this window can stop watching its run without losing anything: no note
// still waits for the receipt of the turn, no question is on screen, and no
// voice call reads the reply. The run itself goes on in the background service.
export function runCanBeLeft() {
  const turn = chatState.activeTurn;
  return Boolean(chatState.sending && turn?.runId && !turn.replayOnly && !turn.supplements?.length &&
    !toolPermissions().length && !voiceCallActive(chatState.voiceCall) && !['finishing', 'complete'].includes(turn.phase));
}

export { slashPaletteMatches, isPdfAttachment, attachmentIcon, attachmentLabel, VOICE_CALL_ENDPOINT_KEY };
