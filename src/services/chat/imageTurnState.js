import { requireOpenTurn, recordedReply } from './turnState.js';
// Image identity and delivery belong to the saved turn, not to an expiring
// presentation URL or a shortened scene label.
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { imageSettings, imageConnection } from '../../images/imageSettings.js';
import { constants } from 'node:fs';
import sharp from 'sharp';
import { readExecutionScene } from './executionScenes.js';
import { IMAGE_FOLLOW_UP_PATTERN, shouldCarryForwardRecentMedia } from './messageBuilder.js';
import { updateStateAtomically } from '../../state/stateStore.js';
import { requestIdentity } from '../../runtime/requestContext.js';
import { normalizeMessageBlocks } from '../../domain/message/messageBlocks.js';
import { refreshChatMemorySummary } from '../../memory/chatThreadContext.js';
import { inferImageTask, imageCompletion } from './imageTask.js';
import { requestsPhotoAdjustment } from '../../shared/imageRequestIntent.js';
import { hydrateAttachments } from '../../media/attachments.js';
import { verifyProgressImages } from '../media/savedImages.js';
import { turnLifecycle } from '../../../shared/agent/turnLifecycle.js';

export async function imageFollowUpAttachments({ chat, content, attachments, imageTask, home }) {
  if (attachments.some(a => a.kind === 'image') || imageTask?.action === 'generate' || imageTask?.retryOf) return attachments;
  if (inferImageTask(content, [], imageTask)?.action === 'generate') return attachments;
  const adjustment = requestsPhotoAdjustment(content || '') && inferImageTask(content,
    [{role:'user',content:[{type:'image_url'}]}],imageTask)?.action === 'edit';
  if (imageTask?.action !== 'edit' && !adjustment && !IMAGE_FOLLOW_UP_PATTERN.test(content || '')) return attachments;
  const recent = (chat.messages || []).slice(-4);
  for (let i = recent.length - 1; i >= 0; i--) {
    const message = recent[i];
    if (message.role === 'user' && message.attachments?.some(a => a.kind === 'image')) {
      // A newer upload takes precedence over older generated results.
      // Externalized uploads are read back inline so extraction and the
      // persisted snapshot see the same bytes as a fresh upload.
      return shouldCarryForwardRecentMedia([...recent, {role:'user',content}], recent.length, i) || imageTask?.action === 'edit' || adjustment
        ? [...attachments, ...await hydrateAttachments(message.attachments.filter(a => a.kind === 'image'), { home })]
        : attachments;
    }
    if (message.role !== 'assistant' || !message.metadata?.runId) continue;
    const scene = await readExecutionScene(home, message.metadata.runId, {message});
    if (message.metadata.imageDelivery?.unverified) {
      throw new Error('上次任务有图片无法核实，请重新选择原图。不会退回更早的原图。');
    }
    if (!scene || scene.chatId !== chat.id || scene.messageId !== message.id) continue;
    const images = (scene.selectedImageIds || []).map(id => scene.artifacts.find(a => a.id === id && a.kind === 'image')).filter(Boolean);
    if (!images.length) continue;
    const restored = [];
    for (const image of images) {
      // Only a server-recorded artifact from this chat is eligible. Never fetch
      // arbitrary URLs or decode a client-provided signed-path parameter.
      if (!image.path?.startsWith('/')) throw new Error('上一张成果没有可读取的本地文件，请重新附加图片。');
      let file;
      try {
        file = await open(image.path, constants.O_RDONLY | constants.O_NOFOLLOW);
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error('Invalid image artifact');
        const bytes = await sharp(await file.readFile(), {limitInputPixels:80_000_000}).rotate().png().toBuffer();
        restored.push({id:image.id,kind:'image',label:image.title || '上一张成果',url:`data:image/png;base64,${bytes.toString('base64')}`});
      } catch {
        throw new Error('上一张成果已无法读取，请重新附加图片；不会退回更早的原图。');
      } finally { await file?.close(); }
    }
    // Keep a self-contained input snapshot for later retry, like an upload.
    return [...attachments, ...restored];
  }
  return attachments;
}

export function restoreImageRetry(chat, task) {
  const source = chat.messages.find(m => m.role === 'user' && m.metadata?.runId === task.retryOf);
  if (!source) throw new Error('原图像任务不可用，请重新附加图片。');
  return {content:source.content, attachments:source.attachments || [],
    imageTask:{...(source.metadata?.imageTask || task),count:task.count,retryOf:task.retryOf}};
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const imagesOf = (inputs = []) => inputs.filter(a => a.kind === 'image');
const closedPlan = () => Object.assign(new Error('原图片操作已完成、发生变更或结果尚未确认。请核对图片和费用后重新选择。'),
  {code:'IMAGE_PLAN_CLOSED',statusCode:409});

// Only the API engine can currently distinguish a definitive refusal.
// Pin content, ordered identities, settings and destination together. Raw
// credentials, provider endpoints and image bytes never enter the receipt.
function binding(source, config) {
  const settings = imageSettings(config);
  if (settings.engine !== 'openai-api') return null;
  const connection = imageConnection(config,settings);
  return digest([source.id,source.content,source.metadata.imageTask,settings,
    connection.baseUrl,connection.apiKey,connection.accountId,
    imagesOf(source.attachments).map(a=>[a.id,a.url])]);
}

function retryInputs(source, task, config) {
  const receipt = source?.metadata?.imageRetry;
  if (!receipt?.binding || receipt.binding !== binding(source,config) || receipt.claimedBy ||
      !Array.isArray(receipt.indices) || !receipt.indices.length || receipt.indices.length !== task.count)
    throw closedPlan();
  const original = source.metadata.imageTask;
  const inputs = imagesOf(source.attachments);
  const size = original.separately ? inputs.length : original.count;
  if (receipt.indices.some((i,n,list)=>!Number.isInteger(i) || i<0 || i>=size || (n && i<=list[n-1])))
    throw closedPlan();
  return original.separately ? receipt.indices.map(i=>inputs[i]) : inputs;
}

// History can outlive the chat, provider configuration, or an earlier
// claim. Reuse the exact server-side check, exposing only the job count.
export function imageRetryCount(source, config) {
  const count = source?.metadata?.imageRetry?.indices?.length;
  if (!count || !config) return 0;
  try {
    retryInputs(source,{count},config);
    return count;
  } catch {
    return 0;
  }
}

export function resumeImageRetry(chat, task, config) {
  const source = chat.messages.find(m=>m.role==='user' && m.metadata?.runId===task.retryOf);
  const inputs = retryInputs(source,task,config);
  const restored = restoreImageRetry(chat,task);
  const ids = new Set(inputs.map(a=>a.id));
  restored.attachments = inputs;
  restored.imageTask.references = (restored.imageTask.references || []).filter(ref=>ids.has(ref.attachmentId));
  return restored;
}

export async function persistResolvedImageTask(context, task, hydrated, config) {
  const stamps = imagesOf(hydrated).map(image=>({id:image.id,digest:digest(image.url)}));
  await updateStateAtomically(state => {
    requireOpenTurn(state, context);
    const chat = state.chats.find(c => c.id === context.chatId);
    const message = chat?.messages.find(m => m.role === 'user' && m.metadata?.runId === context.runId);
    if (!message) throw new Error('原图像请求已不存在。');
    if (task.retryOf) {
      // Claim before dispatch, under the same lock as the new request. A
      // second retry ID cannot consume an already claimed set of inputs.
      const source = chat.messages.find(m=>m.role==='user' && m.metadata?.runId===task.retryOf);
      const expected = retryInputs(source, task, config);
      if (source.content!==message.content || stamps.length!==expected.length ||
          stamps.some((entry,i)=>entry.id!==expected[i].id ||
            source.metadata.imageRetry.stamps.find(row=>row.id===entry.id)?.digest!==entry.digest)) throw closedPlan();
      source.metadata.imageRetry.claimedBy = context.runId;
    }
    message.metadata.imageTask = task;
    if (task.action === 'analyze') return;
    const images = imagesOf(message.attachments);
    if (images.length!==stamps.length || new Set(images.map(a=>a.id)).size!==images.length ||
        images.some((a,i)=>!a.id || a.id!==stamps[i].id)) throw closedPlan();
    message.metadata.imageRetry = {binding:binding(message,config),stamps};
  }, {home:context.home});
}

export async function persistImageProgress(context, {artifacts, count, proofs}, agent) {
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
    if (proofs) run.imageCheckpoint = {chatId:chat.id,runId:run.runId,requestId:run.requestId,proofs};
    run.assistantMessageId = message.id;
    chat.updatedAt = new Date().toISOString();
    refreshChatMemorySummary(chat);
  }, {home:context.home});
  return message;
}

// Boot recovery runs inside the state transaction, before bootstrap can read
// the chat. Never infer "not yet dispatched" from a missing or changed file.
export async function verifyInterruptedReply(state, run, home) {
  const chat = state.chats?.find(c=>c.id===run.chatId);
  const message = chat && recordedReply(chat,run);
  const delivery = message?.metadata?.imageDelivery;
  if (delivery?.status !== 'running') return;
  const valid = await verifyProgressImages(home,state,chat,run,message);
  const ids = new Set(valid.map(a=>a.id));
  const submitted = (message.attachments || []).filter(a=>a.kind==='image');
  const records = Array.isArray(run.imageCheckpoint?.proofs) ? run.imageCheckpoint.proofs : submitted;
  const items = records.map(a=>({id:a?.id,status:'saved',verified:ids.has(a?.id)}));
  const {completedIds} = turnLifecycle({action:'recover',items,explicitResume:false});
  const attachments = valid.filter(a=>completedIds.includes(a.id));
  const checked = attachments.length;
  const count = Number.isSafeInteger(delivery.count) && delivery.count > 0 ? delivery.count : submitted.length;
  const unresolved = Math.max(0,Math.max(submitted.length,records.length,
    Number.isSafeInteger(delivery.generated) ? delivery.generated : 0)-checked);
  // Never discard an older interrupted turn's only pointers to its originals.
  if (unresolved && !run.imageCheckpoint) run.unverifiedAttachments = submitted;
  delivery.generated = checked;
  delivery.unverified = unresolved;
  delivery.verifiedIds = attachments.map(a=>a.id);
  message.attachments = attachments;
  const lines = attachments.map(a=>`![${a.title}](${a.url})`);
  lines.push(`已核实 ${checked}/${count} 张。`);
  if (unresolved) lines.push(`${unresolved} 张原有记录无法核实，请先检查文件和费用。`);
  lines.push('图片任务已中断，未自动重发。');
  message.content = lines.join('\n\n');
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
