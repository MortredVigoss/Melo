// UI-local drafts only. The displayed editor and hidden drafts never share
// attachments or retry identities. No draft is written to chat history.
import { chatState } from './state.js';
import { getBootstrap, isOverview } from './context.js';
import { consumeImageTask, forgetImageDraft, hasImageDraft, restoreImageTask, selectImageDraft } from '../../imageControls.js';

export const currentOwner = () => isOverview() ? null : getBootstrap()?.settings?.selectedChatId || null;
const blank = () => ({ composer: '', composerAttachments: [], composerRetry: null, restartRisk:null, pendingNotes:null, commandToken:null, recoveredDrafts: [] });
const snapshot = state => ({
  composer:state.composer, composerAttachments:state.composerAttachments,
  composerRetry:state.composerRetry, restartRisk:state.restartRisk, pendingNotes:state.pendingNotes, commandToken:state.commandToken, recoveredDrafts:state.recoveredDrafts,
});
const occupied = (entry, owner) => Boolean(entry.composer || entry.composerAttachments.length ||
  entry.composerRetry || entry.restartRisk || hasImageDraft(owner) || readingAttachments(owner));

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
export function draftDestination(owner, {attachment = false} = {}) {
  const lifetimes = chatState.draftLifetimes;
  if (!lifetimes.has(owner)) lifetimes.set(owner, {});
  const key = lifetimes.get(owner);
  const version = key.attachmentVersion;
  return () => chatState.draftLifetimes.get(owner) === key &&
    (!attachment || version === key.attachmentVersion) ? editorFor(owner) : null;
}

// Count only reads that still target this generation. A late finally from
// a retired selection must never release a newer batch of the same chat.
export function readingAttachments(owner) {
  return Boolean(chatState.draftLifetimes.get(owner)?.reads?.size);
}

export function beginAttachmentRead(owner) {
  const lifetime = chatState.draftLifetimes.get(owner);
  const reads = lifetime.reads ??= new Set();
  const ticket = Symbol();
  reads.add(ticket);
  return () => reads.delete(ticket);
}

// Navigation parks a draft. Replacement, recovery or submission retires it.
export function retireAttachmentReads(owner) {
  const lifetime = chatState.draftLifetimes.get(owner);
  if (lifetime) {
    lifetime.attachmentVersion = Symbol();
    lifetime.reads = null;
  }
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
    chatState.pendingTurns.delete(owner);
    chatState.followUps = chatState.followUps.filter(item => item.chatId !== owner);
    if (owner === chatState.streamingChatId && chatState.activeTurn) chatState.activeTurn.discarded = true;
  }
}

function restore(entry, owner, item) {
  retireAttachmentReads(owner);
  entry.commandToken = null;
  if (entry === chatState) entry.slashPalette.open = false;
  entry.composer = item.composer;
  entry.composerAttachments = item.composerAttachments;
  entry.composerRetry = item.composerRetry;
  entry.restartRisk = item.restartRisk || null;
  entry.pendingNotes = item.pendingNotes || null;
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
  if (owner !== chatState.draftOwner || chatState.sending || readingAttachments(owner)) return;
  const item = chatState.recoveredDrafts.shift();
  if (!item) return;
  if (occupied(chatState, owner)) {
    const { composer, composerAttachments, composerRetry, restartRisk, pendingNotes } = chatState;
    chatState.recoveredDrafts.push({composer, composerAttachments, composerRetry, restartRisk, pendingNotes, imageTask:consumeImageTask(owner, {configuredOnly:true})});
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
    const retry = entry.composerRetry;
    if (retry?.imageTask && !hasImageDraft(retry.chatId)) yield retry.imageTask;
    for (const draft of entry.recoveredDrafts) {
      yield draft.imageTask;
      if (draft.composerRetry?.imageTask?.mask !== draft.imageTask?.mask) yield draft.composerRetry?.imageTask;
    }
  }
  for (const retries of chatState.imageRetries.values()) {
    for (const retry of retries.values()) yield retry.imageTask;
  }
}


export function reconcileNotes(owner, usedIds) {
  if (!usedIds?.length) return;
  const entry = editorFor(owner);
  const used = new Set(usedIds);
  // Only retire a verbatim recovery. Never overwrite text the user edited.
  const reconcile = item => {
    const notes = item.pendingNotes;
    if (!notes || item.composer !== notes.map(row => row.text).join('\n')) return;
    const remaining = notes.filter(row => !used.has(row.id));
    item.pendingNotes = remaining.length ? remaining : null;
    item.composer = remaining.map(row => row.text).join('\n');
  };
  reconcile(entry);
  entry.recoveredDrafts = entry.recoveredDrafts.filter(item => {
    reconcile(item);
    return item.composer || item.composerAttachments.length || item.imageTask || item.composerRetry;
  });
}

export function invalidateImageRetry(owner) {
  const entry = owner === chatState.draftOwner ? chatState : chatState.drafts.get(owner);
  const retry = entry?.composerRetry;
  if (!retry?.imageTask) return;
  // Discard obsolete masks and replay authority but keep the billing
  // warning until the user confirms a fresh request.
  if (retry.interrupted) entry.restartRisk = {requestId:retry.requestId, content:retry.content, chatId:owner};
  entry.composerRetry = null;
}


// An asynchronous command can itself navigate. Clear only the command
// that launched it, even if its original editor has since been parked.
export function commandReceipt(owner) {
  const token = Symbol(), original = chatState.composer;
  const destination = draftDestination(owner);
  chatState.commandToken = token;
  return () => {
    const target = destination();
    if (target?.commandToken !== token || target.composer !== original) return;
    target.composer = '';
    target.commandToken = null;
  };
}
