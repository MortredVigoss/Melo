// The pictures of a conversation: those the user supplied and those an answer
// delivered. Their identity belongs to the saved turn, not to an expiring
// presentation URL or a shortened scene label.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import sharp from 'sharp';
import { hydrateAttachments } from '../../media/attachments.js';
import { loadState } from '../../state/stateStore.js';
import { findArchivedRun } from '../../persistence/turnArchive.js';
import { verifyProgressImages } from '../media/savedImages.js';
import { recordedReply } from './turnState.js';
import { readExecutionScene } from './executionScenes.js';

const label = picture => picture.label || picture.fileName || picture.title || '';

/** A saved result. Only an artifact the server recorded for this chat is eligible; a client-provided path or an arbitrary URL never is. */
async function readResult(artifact) {
  if (!artifact.path?.startsWith('/')) throw new Error('上一张成果没有可读取的本地文件，请重新附加图片。');
  let file;
  try {
    file = await open(artifact.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error('Invalid image artifact');
    const bytes = await sharp(await file.readFile(), { limitInputPixels: 80_000_000 }).rotate().png().toBuffer();
    return { id: artifact.id, kind: 'image', label: artifact.title || '上一张成果', url: `data:image/png;base64,${bytes.toString('base64')}` };
  } catch {
    throw new Error('上一张成果已无法读取，请重新附加图片；不会退回更早的原图。');
  } finally { await file?.close(); }
}

// A crash can leave the scene missing or stale. Recheck the persisted
// checkpoint in this workspace and keep its order. Returning an empty or
// shortened group would silently select older pictures or renumber them.
async function recoveredPictures(message, { chat, home }) {
  const unavailable = () => Object.assign(new Error('上一轮图片无法核实，请重新附加原图。'), {
    code:'IMAGE_RECOVERY_UNVERIFIED',statusCode:409,
  });
  const {runId,turnRequestId} = message.metadata;
  if (!home || !runId || !turnRequestId || message.metadata.chatId !== chat.id) throw unavailable();
  const state = await loadState({home});
  const owner = state.chats.find(c=>c.id===chat.id);
  const matches = (state.chatRuns || []).filter(run=>run.runId===runId);
  const run = matches[0] || findArchivedRun(home,chat.id,{runId});
  if (!owner || owner.projectId!==chat.projectId || matches.length>1 || run?.status!=='interrupted' ||
      run.chatId!==chat.id || run.requestId!==turnRequestId || run.assistantMessageId!==message.id) throw unavailable();
  const reply = recordedReply(owner,run);
  const delivery = reply?.metadata?.imageDelivery;
  if (delivery?.status!=='interrupted' || delivery.unverified || !Array.isArray(delivery.verifiedIds) ||
      !delivery.verifiedIds.length) throw unavailable();
  const inputs = new Map();
  const verified = await verifyProgressImages(home,state,owner,run,reply,(id,bytes,type)=>{
    if (bytes.length<=32*1024*1024) inputs.set(id,'data:'+type+';base64,'+bytes.toString('base64'));
  });
  if (verified.length!==delivery.verifiedIds.length ||
      verified.some(({id},i)=>id!==delivery.verifiedIds[i] || !inputs.has(id))) throw unavailable();
  return verified.map(({id,title},i)=>({
    names:[title,run.imageCheckpoint.proofs[i].name],
    supplied:{id,kind:'image',label:title,url:inputs.get(id)},
  }));
}

/** What a message supplies, including verified results after a restart. */
async function picturesHeld(message, { chat, home }) {
  if (message.role === 'user') return (message.attachments || []).filter(row => row.kind === 'image').map(row => ({ names: [label(row)], supplied: row }));
  if (message.role==='assistant' && message.metadata?.imageDelivery?.status==='interrupted')
    return recoveredPictures(message,{chat,home});
  if (message.role !== 'assistant' || !message.metadata?.runId) return [];
  const scene = await readExecutionScene(home, message.metadata.runId);
  if (!scene || scene.chatId !== chat.id || scene.messageId !== message.id) return [];
  return (scene.selectedImageIds || []).map(id => scene.artifacts.find(row => row.id === id && row.kind === 'image')).filter(Boolean)
    .map(result => ({ names: [label(result), basename(String(result.path || ''))], result }));
}

/** The pictures of one message, readable as data URLs. `name` keeps those it names. */
export async function picturesOf(message, { chat, home, name = '' }) {
  const held = (await picturesHeld(message, { chat, home })).filter(row => !name || row.names.includes(name));
  const supplied = await hydrateAttachments(held.filter(row => row.supplied).map(row => row.supplied), { home });
  const results = [];
  for (const row of held) if (row.result) results.push(await readResult(row.result));
  return [...supplied.map(row => ({ ...row, label: label(row) })), ...results];
}

/** The pictures supplied or delivered last, or the latest ones with this name. */
export async function latestPictures({ chat, home, name = '' }) {
  for (const message of (chat.messages || []).toReversed()) {
    const pictures = await picturesOf(message, { chat, home, name });
    if (pictures.length) return pictures;
  }
  return [];
}
