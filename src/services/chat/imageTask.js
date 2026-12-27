import { pendingTurnReading, turnNeedsMessage } from '../../runtime/turnAccess.js';
import { currentRequestContext } from '../../runtime/requestScope.js';
import { requestAllowsTool } from '../../../shared/agent/retrieval/requestPolicy.js';
import { runtimeMessage } from '../../../shared/agent/runtimeMessages.js';
import { validateImagePrompt, IMAGE_REVIEW_INSTRUCTIONS, parseImageReview, formatImageReview } from '../../images/imagePrompts.js';
import sharp from 'sharp';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { basename } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import {
  imageSettings,
  imageConnection,
  checkMaskSource,
  visionConnection,
  validateImageTask,
} from '../../images/imageSettings.js';
import { generateApiImage } from '../../images/openaiImageEngine.js';
import { generateImageViaCodex, editImageViaCodex } from '../../images/codexImageEngine.js';
import { generateImageViaMinimax } from '../../images/imageGen.js';
import { saveImageArtifact } from '../../images/imageArtifacts.js';
import { outputQuantity, requestedImageCount } from './requestedImageCount.js';
import { hydrateAttachments } from '../../media/attachments.js';
import { createOpenAICompatibleReply } from '../../openai.js';
import { detectImageMimeFromBytes } from '../../images/imageGen.js';
import { familyReading } from '../../../shared/agent/interpretation/reading.js';
import { possibleEffects, requestsPicture } from '../../../shared/agent/interpretation/parse.js';

const hasPicture = message => message?.role === 'user' && Array.isArray(message.content) && message.content.some(part => part.type === 'image_url');

/**
 * The picture this turn produces without asking the model first: one chosen on
 * screen, or one a reading could prove in the current message, whose words then
 * become the prompt. Everything else goes through the loop, where the model
 * decides with the image tool: work with more parts, and any message nobody has read.
 */
export function inferImageTask(text, messages, explicit, interpretation = null) {
  if (explicit && explicit.action !== 'auto') return validateImageTask({ ...explicit, count: explicit.count ?? requestedImageCount(text) });
  const read = interpretation?.text === text ? familyReading(interpretation, 'authorization') : null;
  const taskFor = (action, options) => ({ ...validateImageTask({ ...explicit, action, count: explicit?.count ?? requestedImageCount(text), references: explicit?.references ?? [] }), ...options });
  const effects = possibleEffects(read), pictures = effects.some(row => row.kind === 'generate_media');
  // Options chosen on screen for looking at a picture still apply. Until a reading
  // says that nothing is to be produced, the loop may ask to produce it.
  const otherwise = explicit ? taskFor('analyze', !read || pictures ? { undecided: true } : {}) : null;
  if (effects.length !== 1 || !effects[0].current || !requestsPicture(read) || read.urlsToRead.length) return otherwise;
  const [{ revises }] = effects;
  const latest = messages.findLast(message => message.role === 'user');
  const supplied = hasPicture(latest) ? latest.content.filter(part => part.type === 'image_url').length : 0;
  // An earlier picture that is not at hand, or an unclear use of supplied ones, must not turn into a different paid request.
  if (!supplied && (revises !== false || read.refersToPreviousAttachment !== false) || typeof revises !== 'boolean') return otherwise;
  if (revises) {
    const chosen = explicit?.count ?? outputQuantity(text);
    const each = effects[0].imageGrouping === 'each' && supplied > 1 && !explicit?.references?.length && !explicit?.mask;
    if (each && chosen != null && chosen !== supplied) throw new Error('逐图编辑与成品数量不一致，请选择要编辑的图片或调整数量。');
    return taskFor('edit', each ? { separately: true, count: supplied } : { separately: false });
  }
  // What a new picture shows may have to be looked up first.
  return read.needsCurrentData === false ? taskFor('generate') : otherwise;
}

/** The words of the latest user message. */
export function latestUserText(messages) {
  const content = (Array.isArray(messages) ? messages : []).findLast(message => message?.role === 'user')?.content;
  return (Array.isArray(content) ? content.map(part => part?.text).filter(Boolean).join(' ') : String(content || '')).trim();
}

/**
 * The bytes of a picture that arrived inline. Only data: URLs are read. A bot
 * passes on links that anyone may have written, so fetching one here would let
 * them reach this computer's own network. The bytes decide what the file is,
 * not the declared type; anything under 1 KB is a placeholder.
 */
export function inlineImageBytes(url) {
  const [, encoded] = /^data:image\/[^;,]+;base64,(.*)$/is.exec(String(url || '')) || [];
  const bytes = encoded ? Buffer.from(encoded, 'base64') : null;
  return bytes && bytes.length >= 1024 && detectImageMimeFromBytes(bytes) ? bytes : null;
}

// A failed generation is reported and never silently retried on another paid
// service. Each saved artifact belongs to one actual request, including partial
// success. Reopening the scene only reads these observations.
export async function runImageTask(options) {
  return (await runImageTaskWithReceipt(options))?.reply ?? null;
}

export function imageCompletion(evidenceIds, requested, reviewIncomplete = false) {
  const completedSteps = evidenceIds.length;
  const outcome = !completedSteps ? 'blocked' : completedSteps < requested || reviewIncomplete ? 'partial' : 'completed';
  const reason = !completedSteps ? 'IMAGE_GENERATION_FAILED' : completedSteps < requested ? 'IMAGE_PARTIAL'
    : reviewIncomplete ? 'IMAGE_REVIEW_INCOMPLETE' : 'IMAGE_SAVED';
  return { version: 1, kind: 'action', outcome, reason, completedSteps, evidenceIds,
    goalState: outcome === 'completed' ? 'verified' : 'unverified' };
}

export async function runImageTaskWithReceipt({
  task,
  config,
  messages,
  attachments = [],
  workspace,
  signal,
  sseEmitter,
  onDelta,
  onImageProgress,
  onJobs,
  selectedModel,
  home,
  dependencies = {},
  imageAllowed = () => true,
  imagePlanChanged = () => false,
}) {
  if (!task || task.action === 'analyze') return null;
  task = validateImageTask(task);
  // Reference images may be externalized uploads; inlineImageBytes only
  // accepts data: URIs, so read them back inline first (no-op when already so).
  attachments = await hydrateAttachments(attachments, { home });
  const prompt = validateImagePrompt(latestUserText(messages));
  const settings = imageSettings(config),
    engine = settings.engine;
  if (!workspace?.rootPath) throw new Error('图像任务需要可写的聊天工作空间。');
  const api = engine === 'openai-api' ? imageConnection(config, settings) : null;
  if (task.mask && engine !== 'openai-api')
    throw new Error(
      '当前生图通道未开放局部遮罩。请在图像设置中选择支持编辑的图像 API，再提交本次局部修改。',
    );
  if (task.action === 'edit' && !['codex-oauth', 'openai-api'].includes(engine))
    throw new Error('当前引擎仅接入文生图，请选择 Codex OAuth 或图像 API 进行编辑。');
  let latest = messages
      .filter(
        (m) =>
          m.role === 'user' &&
          Array.isArray(m.content) &&
          m.content.some((p) => p.type === 'image_url'),
      )
      .at(-1),
    inputs = (Array.isArray(latest?.content) ? latest.content : []).filter(
      (p) => p.type === 'image_url',
    );
  if (task.action === 'generate')
    inputs = attachments
      .filter((a) => a.kind === 'image')
      .map((a) => ({ type: 'image_url', image_url: { url: a.url }, role: 'reference' }));
  if (task.references.length) {
    const roles = new Map(task.references.map((ref) => [ref.attachmentId, ref.role]));
    if (task.references.some((ref) => !attachments.some((a) => a.id === ref.attachmentId)))
      throw new Error('参考图片已被移除，请重新选择图片用途。');
    inputs = attachments
      .filter((a) => a.kind === 'image')
      .map((a) => ({
        type: 'image_url',
        image_url: { url: a.url },
        role: roles.get(a.id) || 'reference',
      }));
  }
  if (inputs.length && !['codex-oauth', 'openai-api'].includes(engine))
    throw new Error('当前引擎未接入参考图，请选择 Codex OAuth 或图像 API。');
  const originals = attachments.filter(a => a.kind === 'image');
  checkMaskSource(task,originals);
  if (task.action === 'edit' && originals.length && !task.references.length)
    inputs = originals.map(a => ({ type:'image_url', image_url:{url:a.url} }));
  if (task.action === 'edit' && task.references.length) {
    const subject = inputs.findIndex(part => part.role === 'subject');
    if (subject > 0) inputs.unshift(...inputs.splice(subject,1));
  }
  const images = [];
  for (const part of inputs) {
    const bytes = inlineImageBytes(part.image_url?.url);
    if (!bytes) throw new Error('参考图无法安全读取，请重新附加原图。');
    images.push({
      buffer: await sharp(bytes, { limitInputPixels: 80_000_000 })
        .rotate()
        .png()
        .toBuffer(),
      mimeType: 'image/png',
      role: part.role || 'reference',
    });
  }
  if (task.action === 'edit' && !images.length) throw new Error('编辑图片需要附加至少一张原图。');
  const requestModel =
    api?.model ||
    (engine === 'codex-oauth'
      ? settings.codexModel
      : engine === 'minimax'
        ? 'image-01'
        : '本地配置模型');
  const emit = (e) => {
    try {
      sseEmitter?.('execution_event', e);
    } catch {}
  };
  emit({
    kind: 'image-task',
    task: { action: task.action, count: task.count, engine, model: requestModel },
  });
  const separately = task.separately === true && task.action === 'edit';
  if (separately && (task.count !== images.length || task.references.length || task.mask))
    throw new Error('逐图编辑需要每张原图对应一个成品，不能混用参考图或遮罩。');
  const jobs = separately ? images.map(image => [image]) : Array.from({ length: task.count }, () => images);
  // Store each item before a request starts. A crash, transport failure or
  // failed local save cannot make this item look safe to submit again.
  const slots = jobs.map((_, index) => ({ index, status:'pending',
    ...(separately ? { sourceId:originals[index]?.id } : {}) }));
  const checkpoint = async () => {
    await onJobs?.(structuredClone(slots));
    emit({kind:'image-jobs', retryable:slots.filter(s=>s.status === 'pending' || s.status === 'rejected').length,
      uncertain:slots.filter(s=>s.status === 'unknown').length});
  };
  await checkpoint();
  let before;
  if (images.length && !separately)
    before = await saveImageArtifact(workspace.rootPath, images[0].buffer, {
      prefix: 'reference',
      signal,
    });
  let reviewIncomplete = false;
  const links = [],
    artifacts = [],
    proofs = [],
    failures = [],
    reviews = [];
  let revoked = false;
  const policy = currentRequestContext()?.requestToolPolicy;
  const permitted = remote => {
    // A visible image tool may still only be allowed to view images.
    if (turnNeedsMessage(policy) || !imageAllowed(remote) ||
        (!remote && !requestAllowsTool('image', policy, { action: task.action, engine }))) revoked = true;
    return !revoked;
  };
  for (let index = 0; index < jobs.length; index++) {
    signal?.throwIfAborted();
    for (let pending; (pending = pendingTurnReading(policy, signal));) await pending;
    if (!permitted(engine !== 'sdcpp')) break;
    const jobImages = jobs[index];
    const jobBefore = separately ? await saveImageArtifact(workspace.rootPath, jobImages[0].buffer, { prefix: 'reference', signal }) : before;
    signal?.throwIfAborted();
    const id = `image-${randomUUID()}`;
    const observe = (status, extra = {}) =>
      emit({
        kind: 'operation',
        id,
        module: 'create',
        name: task.action === 'edit' ? 'image_edit' : 'image',
        provider: engine,
        status,
        input: `第 ${index + 1}/${jobs.length} 张 · 请求模型：${requestModel}`,
        ...extra,
      });
    const onPreview = async (encoded, frame) => {
      signal?.throwIfAborted();
      try {
        const saved = await saveImageArtifact(workspace.rootPath, Buffer.from(encoded, 'base64'), {
          prefix: 'preview',
          signal,
        });
        emit({ kind: 'preview', id, url: saved.url, path: saved.path, index: frame });
      } catch (error) {
        if (signal?.aborted) throw error;
      }
    };
    observe('running');
    for (let pending; (pending = pendingTurnReading(policy, signal));) await pending;
    if (!permitted(engine !== 'sdcpp')) {
      observe('cancelled', { errorCode: 'IMAGE_PERMISSION_REVOKED' });
      break;
    }
    const slot = slots[index];
    slot.status = 'unknown';
    await checkpoint();
    signal?.throwIfAborted();
    for (let pending; (pending = pendingTurnReading(policy, signal));) await pending;
    if (!permitted(engine !== 'sdcpp')) {
      slot.status = 'pending';
      await checkpoint();
      observe('cancelled', { errorCode:'IMAGE_PERMISSION_REVOKED' });
      break;
    }
    let generated = false;
    try {
      let result;
      if (engine === 'openai-api')
        result = await (dependencies.api || generateApiImage)({
          connection: api,
          action: task.action,
          referenceRoles: jobImages.map(image => image.role),
          prompt,
          images: jobImages,
          mask: task.mask ? Buffer.from(task.mask.split(',')[1], 'base64') : null,
          quality: settings.quality,
          size: settings.size,
          previews: settings.previews,
          signal,
          onPreview,
        });
      else if (engine === 'codex-oauth') {
        if (jobImages.length)
          result = await (dependencies.edit || editImageViaCodex)({
            prompt,
            sourceImageBytes: jobImages[0].buffer,
            sourceImageMime: jobImages[0].mimeType,
            referenceImages: jobImages.slice(1),
            referenceRoles: jobImages.map(image => image.role),
            action: task.action,
            model: requestModel,
            quality: settings.quality,
            size: settings.size,
            signal,
            onPreview,
            onStage: (e) => emit({ kind: 'pipeline', ...e, id: `${id}:${e.id}` }),
          });
        else
          result = await (dependencies.generate || generateImageViaCodex)({
            prompt,
            model: requestModel,
            quality: settings.quality,
            size: settings.size,
            signal,
            onPreview,
          });
      } else if (engine === 'minimax')
        result = await (dependencies.minimax || generateImageViaMinimax)({
          prompt,
          apiKey: config.minimaxApiKey,
          groupId: config.minimaxGroupId,
          signal,
        });
      else if (engine === 'sdcpp') {
        const { generateWithSdcpp } = await import('../../images/sdcppEngine.js');
        await mkdir(join(workspace.rootPath, 'generated'), { recursive: true });
        for (let pending; (pending = pendingTurnReading(policy, signal));) await pending;
        if (!permitted(false)) {
          observe('cancelled', { errorCode: 'IMAGE_PERMISSION_REVOKED' });
          break;
        }
        const local = await generateWithSdcpp({
          prompt,
          config,
          homeDir: home,
          outputPath: join(workspace.rootPath, 'generated', `local-${randomUUID()}.png`),
          signal,
        });
        result = { ...local, buffer: await readFile(local.path), reportedModel: local.model };
      } else throw new Error('未知生图引擎，请重新选择。');
      signal?.throwIfAborted();
      const saved = await saveImageArtifact(workspace.rootPath, result.buffer, { signal });
      // Report what the service actually returned, and say so when a chosen size was not accepted.
      const actual = await sharp(result.buffer).metadata().catch(() => ({}));
      if (result.sizeFallback) reviews.push(`第 ${index + 1} 张：服务未接受所选尺寸 ${settings.size}，已按服务默认尺寸生成（${actual.width || '?'}×${actual.height || '?'}）。需要 2K/4K 可改用图像 API 连接。`);
      const artifact = {
        id: `artifact-${id}`,
        kind: 'image',
        url: saved.url,
        path: saved.path,
        title: `${task.action === 'edit' ? '编辑' : '生成'}图片 ${index + 1}`,
        engine,
        requestedModel: requestModel,
        reportedModel: result.reportedModel || '',
        requestedQuality: settings.quality,
        reportedQuality: result.reportedQuality || '',
        requestedSize: settings.size,
        ...(actual.width ? { width: actual.width, height: actual.height } : {}),
        ...(jobBefore ? { beforeUrl: jobBefore.url, beforePath: jobBefore.path } : {}),
      };
      generated = true;
      slot.status = 'saved';
      slot.artifactId = artifact.id;
      await checkpoint();
      artifacts.push(artifact);
      links.push(`![${artifact.title}](${saved.url})`);
      observe('completed', {
        outputMessageId: 'output.imageSaved', outputMessageParams: {requestedModel: requestModel, model: result.reportedModel || {messageId:'value.unreported'}, quality:settings.quality,reportedQuality:result.reportedQuality || {messageId:'value.unreported'}},
        artifacts: [artifact],
      });
      if (onImageProgress) {
        proofs.push({id:artifact.id,name:basename(saved.path),url:saved.url,
          sha256:createHash('sha256').update(saved.buffer).digest('hex')});
        await onImageProgress({artifacts:[...artifacts],count:jobs.length,proofs:[...proofs]});
      }
      if (typeof onDelta === 'function')
        try {
          await onDelta({ delta: `\n\n${links.at(-1)}\n\n`, text: links.join('\n\n') });
        } catch {
          /* A detached UI cannot revoke a saved image. */
        }
      if (task.inspect || (task.action === 'edit' && settings.inspectEdits)) {
        for (let pending; (pending = pendingTurnReading(policy, signal));) await pending;
        if (!permitted(true)) break;
        const checkId = `${id}:inspect`;
        let vision;
        try {
          vision = visionConnection(config, { model: selectedModel || config.model });
        } catch {
          reviewIncomplete = true;
          const note = `第 ${index + 1} 张未完成视觉核对：视觉连接不可用，已生成图片保留。`;
          reviews.push(note);
          emit({kind:'pipeline',id:checkId,messageId: 'stage.imageCheck',status:'failed',output:note});
          continue;
        }
        emit({
          kind: 'pipeline',
          id: checkId,
          messageId: 'stage.imageCheck',
          status: 'running',
          model: vision.model,
        });
        for (let pending; (pending = pendingTurnReading(policy, signal));) await pending;
        if (!permitted(true)) {
          emit({kind:'pipeline',id:checkId,messageId:'stage.imageCheck',status:'cancelled',errorCode:'IMAGE_PERMISSION_REVOKED'});
          break;
        }
        try {
          const report = await (dependencies.reply || createOpenAICompatibleReply)({
            ...vision,
            signal,
            workspacePath: null,
            nativeWebSearchEnabled: false,
            systemPrompt: IMAGE_REVIEW_INSTRUCTIONS,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: `${task.action === 'edit' ? '编辑' : '生成'}要求：${prompt}` },
                  ...jobImages.flatMap((image, i) => [
                    {type:'text',text:`参考图 ${i + 1}，用途：${image.role}${i === 0 && task.action === 'edit' ? '（编辑原图）' : ''}`},
                    {type:'image_url',image_url:{url:`data:image/png;base64,${image.buffer.toString('base64')}`}},
                  ]),
                  {type:'text',text:'待核对的最终结果：'},
                  {
                    type: 'image_url',
                    image_url: { url: `data:image/png;base64,${saved.buffer.toString('base64')}` },
                  },
                ],
              },
            ],
          });
          const review = parseImageReview(report);
          if (review.verdict !== 'matched') reviewIncomplete = true;
          const note = formatImageReview(review, index);
          reviews.push(note);
          emit({kind:'pipeline',id:checkId,messageId: 'stage.imageCheck',status:'completed',output:note});
        } catch (error) {
          reviewIncomplete = true;
          reviews.push(`第 ${index + 1} 张未完成视觉核对，已生成图片保留。`);
          emit({
            kind: 'pipeline',
            id: checkId,
            messageId: 'stage.imageCheck',
            status: signal?.aborted ? 'cancelled' : 'failed',
            outputMessageId: 'output.imageUnchecked',
          });
          if (signal?.aborted) throw error;
        }
      }
    } catch (error) {
      if (signal?.aborted) {
        if (!generated) observe('cancelled');
        throw error;
      }
      if (generated) throw error;
      if (error?.executionStarted === false || error?.code === 'REQUEST_TOOL_DENIED') {
        slot.status = 'rejected';
        await checkpoint();
      }
      if (error?.code === 'REQUEST_TOOL_DENIED') {
        revoked = true;
        observe('cancelled', { errorCode: 'IMAGE_PERMISSION_REVOKED' });
        break;
      }
      let message = String(error.message || error);
      for (const key of [config.apiKey, config.minimaxApiKey, api?.apiKey].filter(Boolean))
        message = message.split(key).join('[redacted]');
      message = message.slice(0, 500);
      if (slot.status === 'unknown') message += '（结果未确认，请先核对服务端记录，避免重复收费。）';
      failures.push(`第 ${index + 1} 张：${message}`);
      observe('failed', { output: message, errorCode: 'IMAGE_GENERATION_FAILED' });
    }
  }
  const regrouped=revoked && imagePlanChanged() && imageAllowed(engine!=='sdcpp');
  if (revoked) reviews.push(runtimeMessage(regrouped?'imagePlanChanged':'imagePermissionRevoked', config.replyLanguage || 'zh'));
  const reply = [...links, separately ? `已逐张修改 ${links.length}/${jobs.length} 张。` : `已成功生成 ${links.length}/${task.count} 张。`, ...reviews, ...failures].join(
    '\n\n',
  );
  sseEmitter?.('reply_text', { text: reply, final: true });
  const completion = imageCompletion(artifacts.map(row => row.id), jobs.length, revoked || reviewIncomplete || failures.length > 0);
  if (revoked) completion.reason = regrouped?'IMAGE_PLAN_CHANGED':'IMAGE_PERMISSION_REVOKED';
  return { reply, completion };
}
