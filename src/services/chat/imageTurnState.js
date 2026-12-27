import { verifyProgressImages } from '../media/savedImages.js';
import { createHash } from 'node:crypto';
import { imageSettings, imageConnection, visionConnection } from '../../images/imageSettings.js';
import { turnLifecycle } from '../../../shared/agent/turnLifecycle.js';
import { imageReferenceScope } from '../../../shared/agent/imageSelection.js';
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
 * a reading found that the message refers to it, or an ordinal restricts an otherwise implicit fallback. When nobody has read the message the
 * answering model still has the previous exchange in front of it, and takes any earlier picture with the image tool.
 * `reading` is awaited only if there is something to refer to.
 */
export async function imageFollowUpAttachments({ chat, content, attachments, imageTask, home, reading = null }) {
  if (attachments.some(a => a.kind === 'image') || imageTask?.action === 'generate' || imageTask?.retryOf) return attachments;
  const recent = (chat.messages || []).slice(-4);
  const refers = reading && recent.some(holdsMedia) ? readFlag(await reading, 'continuation', 'refersToPreviousAttachment') : null;
  const scope=refers===null && content ? imageReferenceScope(content) : null;
  const restrictHistory=scope?.hasSelection && scope.referencesImage;
  if (refers !== true && imageTask?.action !== 'edit' && !(refers === null && (imageTask?.action === 'analyze'||restrictHistory))) return attachments;
  for (const message of recent.toReversed()) {
    const pictures = await picturesOf(message, { chat, home });
    if (pictures.length) return [...attachments, ...pictures];
    // The message is about what was supplied last, and that is not a picture.
    if ((refers === true || restrictHistory) && message.attachments?.some(a => ['audio', 'video', 'link'].includes(a.kind))) return attachments;
  }
  return attachments;
}

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const retryChanged=()=>Object.assign(new Error('重试范围、原图或图片连接已变化，请重新确认。'),{code:'IMAGE_PLAN_CLOSED',statusCode:409});
const imageStamps=inputs=>inputs.filter(a=>a.kind==='image').map(a=>({id:a.id,digest:digest(a.url)}));
function inspectionBinding(task,config,model) {
  if(!task.inspect && !(task.action==='edit' && imageSettings(config).inspectEdits))return null;
  try {
    const vision=visionConnection(config,{model:model||config.model});
    return digest([vision.activeLlmProfileId,vision.authMode,vision.apiProtocol,vision.baseUrl,
      vision.apiKey,vision.accountId,vision.model]);
  } catch {return undefined;}
}
function binding(source,config) {
  const settings=imageSettings(config);
  if (settings.engine!=='openai-api') return null;
  const connection=imageConnection(config,settings);
  const inspection=inspectionBinding(source.metadata.imageTask,config);
  if(inspection===undefined)return null;
  return digest([source.id,source.content,source.metadata.imageTask,source.metadata.imageJobs,
    source.metadata.imageSelection,settings,connection.baseUrl,connection.apiKey,connection.accountId,inspection,
    imageStamps(source.attachments||[])]);
}

export function imageRetryCount(source,config) {
  if (!config || source?.metadata?.imageRetry?.available!==true) return 0;
  try {
    const count=source.metadata.imageJobs.filter(row=>row.status==='rejected').length;
    restoreImageRetry({messages:[source]},{retryOf:source.metadata.runId,count},config);
    return count;
  } catch {return 0;}
}

export function restoreImageRetry(chat, task, config) {
  const sources=chat.messages.filter(m=>m.role==='user'&&m.metadata?.runId===task.retryOf);
  if(sources.length!==1)throw retryChanged();
  const [source]=sources;
  if(config) {
    const receipt=source.metadata.imageRetry;
    if(receipt?.available!==true || !receipt.binding || receipt.claimedBy || receipt.binding!==binding(source,config))throw retryChanged();
  }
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

export async function persistResolvedImageTask(context,task,slots,config,inputs=[],model) {
  const stamps=imageStamps(inputs);
  await updateStateAtomically(state => {
    requireOpenTurn(state, context);
    const chat=state.chats.find(c=>c.id===context.chatId);
    const message=chat?.messages.find(m=>m.role==='user' && m.metadata?.runId===context.runId);
    if (!message) throw new Error('原图像请求已不存在。');
    if(task.retryOf && !slots) {
      const parent=chat.messages.find(m=>m.role==='user'&&m.metadata?.runId===task.retryOf);
      const receipt=parent?.metadata.imageRetry;
      const expected=restoreImageRetry(chat,task,config).attachments.filter(a=>a.kind==='image');
      if(receipt?.available!==true || !receipt.binding || receipt.claimedBy || receipt.binding!==binding(parent,config) ||
        receipt.inspection!==inspectionBinding(task,config,model) ||
        message.content!==parent.content || stamps.length!==expected.length ||
        stamps.some((entry,i)=>entry.id!==expected[i].id||!receipt.stamps?.some(row=>row.id===entry.id&&row.digest===entry.digest)))throw retryChanged();
      receipt.claimedBy=context.runId;
    }
    message.metadata.imageTask = task;
    if(slots) {
      message.metadata.imageJobs=slots;
      message.metadata.imageRetry={binding:binding(message,config),stamps,inspection:inspectionBinding(task,config,model)};
    }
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
  // A legacy text-only reply has no image projection to replace. Keep its
  // existing prose ahead of the recovery notice and the later tool trace.
  if (!run.imageCheckpoint && !submitted.length && delivery.unverified===0 && message.content)
    lines.unshift(message.content);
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
