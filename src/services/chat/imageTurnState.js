import { requireOpenTurn, recordedReply } from './turnState.js';
import { picturesOf } from './conversationPictures.js';
import { updateStateAtomically } from '../../state/stateStore.js';
import { requestIdentity } from '../../runtime/requestContext.js';
import { normalizeMessageBlocks } from '../../domain/message/messageBlocks.js';
import { refreshChatMemorySummary } from '../../memory/chatThreadContext.js';
import { readFlag } from '../../../shared/agent/interpretation/reading.js';
import { imageCompletion } from './imageTask.js';

const holdsMedia = message => message.attachments?.some(a => ['image', 'audio', 'video', 'link'].includes(a.kind)) || message.role === 'assistant' && Boolean(message.metadata?.runId);

/**
 * The earlier picture this message is about, added to it: because the choice made on screen needs one, or because
 * a reading found that the message refers to it. Nothing else brings one back. When nobody has read the message the
 * answering model still has the previous exchange in front of it, and takes any earlier picture with the image tool.
 * `reading` is awaited only if there is something to refer to.
 */
export async function imageFollowUpAttachments({ chat, attachments, imageTask, home, reading = null }) {
  if (attachments.some(a => a.kind === 'image') || imageTask?.action === 'generate' || imageTask?.retryOf) return attachments;
  const recent = (chat.messages || []).slice(-4);
  const refers = reading && recent.some(holdsMedia) ? readFlag(await reading, 'continuation', 'refersToPreviousAttachment') : null;
  if (refers !== true && imageTask?.action !== 'edit' && !(refers === null && imageTask?.action === 'analyze')) return attachments;
  for (const message of recent.toReversed()) {
    const pictures = await picturesOf(message, { chat, home });
    if (pictures.length) return [...attachments, ...pictures];
    // The message is about what was supplied last, and that is not a picture.
    if (refers === true && message.attachments?.some(a => ['audio', 'video', 'link'].includes(a.kind))) return attachments;
  }
  return attachments;
}

export function restoreImageRetry(chat, task) {
  const source = chat.messages.find(m => m.role === 'user' && m.metadata?.runId === task.retryOf);
  const original = source?.metadata.imageTask;
  const slots = source?.metadata.imageJobs;
  if (!original || !Array.isArray(slots) || slots.length !== original.count ||
      chat.messages.some(m=>m.role==='user' && m.metadata?.imageTask?.retryOf===task.retryOf && Array.isArray(m.metadata.imageJobs)))
    throw new Error('无法确认重试范围或该批已补做，请核对最新任务。');
  const retry = slots.filter(row => row.status === 'pending' || row.status === 'rejected');
  if (!retry.length || retry.length !== task.count) throw new Error('可重试的图片数量有变，请核对最新任务。');
  let attachments = source.attachments || [];
  if (original.separately) {
    const images = attachments.filter(a=>a.kind==='image');
    if (images.length !== slots.length || new Set(images.map(a=>a.id)).size !== images.length ||
        slots.some((row,index)=>row.index !== index || !row.sourceId || images[index].id !== row.sourceId))
      throw new Error('重试原图已变更，请重新选择。');
    attachments = retry.map(row=>images[row.index]);
  }
  return {content:source.content, attachments,
    imageTask:{...original, count:retry.length, retryOf:task.retryOf}};
}

export async function persistResolvedImageTask(context, task, slots) {
  await updateStateAtomically(state => {
    requireOpenTurn(state, context);
    const message = state.chats.find(c => c.id === context.chatId)?.messages.find(m => m.role === 'user' && m.metadata?.runId === context.runId);
    if (!message) throw new Error('原图像请求已不存在。');
    message.metadata.imageTask = task;
    if (slots) message.metadata.imageJobs = slots;
  }, {home:context.home});
}

export async function persistImageProgress(context, {artifacts, count}, agent) {
  let message;
  await updateStateAtomically(state => {
    const run = requireOpenTurn(state, context);
    const chat = state.chats.find(c => c.id === context.chatId);
    if (!chat) throw new Error('Chat no longer exists.');
    message = recordedReply(chat, run);
    const content = [...artifacts.map(a => `![${a.title}](${a.url})`),`已成功生成 ${artifacts.length}/${count} 张。`,'已生成图片已保存。'].join('\n\n');
    if (!message) {
      message = {id:`image-reply-${context.runId}`,role:'assistant',createdAt:new Date().toISOString(),metadata:{...requestIdentity(context),agent}};
      chat.messages.push(message);
    }
    Object.assign(message,{content,blocks:normalizeMessageBlocks([],content),attachments:artifacts.map(a=>({id:a.id,kind:'image',url:a.url,label:a.title}))});
    message.metadata.imageDelivery = {status:'running',count,generated:artifacts.length};
    run.assistantMessageId = message.id;
    chat.updatedAt = new Date().toISOString();
    refreshChatMemorySummary(chat);
  }, {home:context.home});
  return message;
}

// Close saved progress under the same lock as the run, including at startup.
export function finishPartialImageReply(state, run) {
  if (!run.chatId || !run.runId || !run.assistantMessageId) return;
  const chat = state.chats?.find(c => c.id === run.chatId);
  const message = chat && recordedReply(chat, run);
  if (message?.metadata?.imageDelivery?.status !== 'running') return;
  const {status} = run;
  message.metadata.imageDelivery.status = status;
  const {count} = message.metadata.imageDelivery;
  const artifacts = (message.attachments || []).filter(row => row.kind === 'image').map(row => row.id);
  message.metadata.completion = {
    ...imageCompletion(artifacts, count, true),
    outcome: status === 'cancelled' ? 'cancelled' : 'partial',
    reason: status === 'cancelled' ? 'CANCELLED' : 'IMAGE_INTERRUPTED',
  };
  message.content = String(message.content || '').replace('已生成图片已保存。', status === 'cancelled'
    ? '已停止剩余生成或核对，已生成图片保留。'
    : '后续生成或核对中断，已生成图片保留。');
  message.blocks = normalizeMessageBlocks([], message.content);
  refreshChatMemorySummary(chat);
  return message;
}
