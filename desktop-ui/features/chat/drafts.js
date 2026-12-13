// UI-local drafts only. The displayed editor and hidden drafts never share
// attachments or retry identities. No draft is written to chat history.
import { chatState } from './state.js';
import { getBootstrap, isOverview } from './context.js';
import { consumeImageTask, forgetImageDraft, hasImageDraft, restoreImageTask, selectImageDraft } from '../../imageControls.js';

export const currentOwner = () => isOverview() ? null : getBootstrap()?.settings?.selectedChatId || null;
const blank = () => ({ composer: '', composerAttachments: [], composerRetry: null, recoveredDrafts: [] });
const snapshot = state => ({
  composer:state.composer, composerAttachments:state.composerAttachments,
  composerRetry:state.composerRetry, recoveredDrafts:state.recoveredDrafts,
});
const occupied = (entry, owner) => Boolean(entry.composer || entry.composerAttachments.length ||
  entry.composerRetry || hasImageDraft(owner));

export function editorFor(owner) {
  if (owner === chatState.draftOwner) return chatState;
  if (!chatState.drafts.has(owner)) chatState.drafts.set(owner, blank());
  return chatState.drafts.get(owner);
}

export function selectEditor(owner = currentOwner()) {
  const old = chatState.draftOwner;
  if (old !== owner) {
    chatState.editorEpoch++;
    if (occupied(chatState, old) || chatState.recoveredDrafts.length) chatState.drafts.set(old, snapshot(chatState));
    const next = chatState.drafts.get(owner) || blank();
    chatState.drafts.delete(owner);
    Object.assign(chatState, next, {
      draftOwner:owner, composerHistoryIndex:-1, composerHistoryDraft:'',
      composerAttachmentMenuOpen:false, composerDragActive:false,
      slashPalette:{open:false, query:'', selectedIndex:0},
    });
  }
  selectImageDraft(owner);
}

// An upload may finish after a switch. Remove its destination on deletion
// or explicit new-chat reset, without cancelling other conversations.
export function draftDestination(owner) {
  const lifetimes = chatState.draftLifetimes;
  if (!lifetimes.has(owner)) lifetimes.set(owner, {});
  const key = lifetimes.get(owner);
  return () => chatState.draftLifetimes.get(owner) === key ? editorFor(owner) : null;
}

export function forgetChatDraft(owner) {
  chatState.draftLifetimes.delete(owner);
  chatState.drafts.delete(owner);
  forgetImageDraft(owner);
  if (chatState.draftOwner === owner) {
    chatState.editorEpoch++;
    Object.assign(chatState, blank());
  }
  chatState.imageRetries.delete(owner);
  if (owner) {
    chatState.followUps = chatState.followUps.filter(item => item.chatId !== owner);
    if (owner === chatState.streamingChatId && chatState.activeTurn) chatState.activeTurn.discarded = true;
  }
}

function restore(entry, owner, item) {
  entry.composer = item.composer;
  entry.composerAttachments = item.composerAttachments;
  entry.composerRetry = item.composerRetry;
  if (item.imageTask) restoreImageTask(item.imageTask, owner);
}

export function returnFailedDraft(owner, item) {
  const entry = editorFor(owner);
  if (occupied(entry, owner)) {
    entry.recoveredDrafts.push(item);
    return item;
  }
  restore(entry, owner, item);
  return entry;
}

// Swapping a draft only changes the editor. A separate submit is required.
export function recoverDraft() {
  const owner = currentOwner();
  if (owner !== chatState.draftOwner || chatState.sending) return;
  const item = chatState.recoveredDrafts.shift();
  if (!item) return;
  if (occupied(chatState, owner)) {
    const { composer, composerAttachments, composerRetry } = chatState;
    chatState.recoveredDrafts.push({composer, composerAttachments, composerRetry, imageTask:consumeImageTask(owner)});
  }
  chatState.editorEpoch++;
  restore(chatState, owner, item);
  chatState.composerHistoryIndex = -1;
  chatState.composerHistoryDraft = '';
}

// A single budget covers every stored mask, including those no longer in
// imageControls' active or parked options while their requests are pending.
export function* heldImageTasks() {
  yield chatState.activeTurn?.reservedImage;
  for (const entry of [chatState, ...chatState.drafts.values()]) {
    for (const draft of entry.recoveredDrafts) yield draft.imageTask;
  }
  for (const retries of chatState.imageRetries.values()) {
    for (const retry of retries.values()) yield retry.imageTask;
  }
}
