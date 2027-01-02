import { imageCapability } from '../../../shared/agent/retrieval/toolNeeds.js';
import { requestAllowsTool } from '../../../shared/agent/retrieval/requestPolicy.js';
import { serverText } from '../../shared/serverText.js';
import { imageSettings, imageConnection } from '../../images/imageSettings.js';
import { generateApiImage } from '../../images/openaiImageEngine.js';
import { shownPicture } from '../../images/shownPicture.js';
/**
 * image tool
 *
 * Image processing: OCR, metadata/EXIF, resize, convert format, view, generate, edit.
 * Uses sharp (resize/convert/info), tesseract.js (OCR), MiniMax (generate).
 *
 * Output routing
 * --------------
 * When `output` is omitted for `process`/`generate`, the result is written to
 * `${workspacePath}/generated/img-<timestamp>-<rand>.<ext>` and the tool
 * returns a short-lived signed URL via `signWorkspaceFileUrl`. The UI's URL
 * detector (src/media/urlDetector.js → IMAGE_EXT) then auto-promotes the URL
 * to a kind='image' attachment so the rendered image appears inline with the
 * assistant's reply.
 *
 * If the caller supplies an explicit `output` path, legacy behaviour is
 * preserved: write to that path, return the path as text.
 */

import { withImageOutput } from '../../safety/imagePublication.js';
import { fileReviewResult } from '../filePublicationResult.js';
import { gatedReadIntoBuffer } from '../../safety/gatedRead.js';
import { resolve, extname, basename, join, isAbsolute } from 'node:path';
import { randomBytes } from 'node:crypto';
import { signWorkspaceFileUrl } from '../../web/urlSigning.js';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20MB

// ─── OCR via tesseract.js ─────────────────────────────────────────────────────

async function ocrImage(filePathOrBuffer) {
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker(['eng', 'chi_sim', 'chi_tra', 'jpn', 'kor'], 1, {
    logger: () => {},
  });
  try {
    const { data } = await worker.recognize(filePathOrBuffer);
    return {
      text: (data.text || '').trim(),
      confidence: data.confidence || 0,
      lines: data.lines?.length || 0,
    };
  } finally {
    await worker.terminate();
  }
}

// ─── Metadata via sharp ──────────────────────────────────────────────────────

async function getImageMeta(buffer) {
  const sharp = (await import('sharp')).default;
  const meta = await sharp(buffer).metadata();
  // Phase 2C: always the gate-approved Buffer, so its length is the size.
  const size = buffer.length;
  return {
    width: meta.width,
    height: meta.height,
    format: meta.format,
    space: meta.space,
    channels: meta.channels,
    depth: meta.depth,
    density: meta.density,
    hasAlpha: meta.hasAlpha,
    orientation: meta.orientation,
    exif: meta.exif ? '(present)' : '(none)',
    size,
  };
}

// ─── Resize / Convert ────────────────────────────────────────────────────────

async function processImage(inputPathOrBuffer, outputPath, options = {}) {
  const sharp = (await import('sharp')).default;
  let pipeline = sharp(inputPathOrBuffer);

  if (options.width || options.height) {
    pipeline = pipeline.resize({
      width: options.width || undefined,
      height: options.height || undefined,
      fit: 'inside',
      withoutEnlargement: true,
    });
  }

  if (options.rotate) pipeline = pipeline.rotate(options.rotate);
  if (options.grayscale) pipeline = pipeline.grayscale();
  if (options.quality) {
    const ext = extname(outputPath).toLowerCase();
    if (ext === '.jpg' || ext === '.jpeg') pipeline = pipeline.jpeg({ quality: options.quality });
    else if (ext === '.png') pipeline = pipeline.png({ quality: options.quality });
    else if (ext === '.webp') pipeline = pipeline.webp({ quality: options.quality });
  }

  const format = extname(outputPath).slice(1).toLowerCase();
  if (format && !options.quality) pipeline = pipeline.toFormat(format === 'jpg' ? 'jpeg' : format);
  const { data:buffer, info } = await pipeline.toBuffer({ resolveWithObject:true });
  return {
    buffer,
    width: info.width,
    height: info.height,
    format: info.format,
    size: info.size,
  };
}

// ─── Workspace output helpers ────────────────────────────────────────────────

function workspaceGeneratedDir(workspacePath) {
  if (!workspacePath || typeof workspacePath !== 'string') return null;
  return join(workspacePath, 'generated');
}

async function allocateWorkspaceOutputPath(workspacePath, extWithDot) {
  const dir = workspaceGeneratedDir(workspacePath);
  if (!dir) return null;
  const ts = Date.now().toString(36);
  const rand = randomBytes(4).toString('hex');
  const ext = (extWithDot || '.png').toLowerCase();
  return join(dir, `img-${ts}-${rand}${ext}`);
}

function resolveOutputPath(outputArg, workspacePath) {
  if (!outputArg) return null;
  if (isAbsolute(outputArg)) return outputArg;
  if (workspacePath) return resolve(workspacePath, outputArg);
  return null;
}

// Honour the selected image service. Failed calls never switch billing accounts.
function resolveEngineOrder(engineArg, { config } = {}) {
  if (engineArg === 'codex') return ['codex-oauth'];
  if (['sdcpp','minimax','codex-oauth','openai-api'].includes(engineArg)) return [engineArg];
  return [imageSettings(config).engine];
}

// ─── Pictures of the conversation ────────────────────────────────────────────

const MAX_SHOWN = 4;

/** `name`: a picture of this conversation or a file. Without it, what was supplied or made last. */
async function findPictures({ path, reference }, action, context) {
  const chatOnly = reference != null;
  if (chatOnly && (path || typeof reference !== 'string' || !reference.trim()))
    return { failure: { ok: false, error: 'INVALID_PARAMS', output: 'Specify either a conversation reference or a file path.' } };
  const name = chatOnly ? reference : path;
  const known = await context.pictures?.find(name || '') || [];
  if (known.length) return { pictures: known };
  if (!name || chatOnly) return { failure: { ok: false, error: 'NO_PICTURE', output: chatOnly ? 'No picture has this name in the conversation. Ask which picture the user means.' : 'There is no picture in this conversation yet. Give the path of a file.' } };
  if (!isAbsolute(name) && !context.workspacePath) return { failure: { ok: false, error: 'WORKSPACE_REQUIRED', output: serverText('workspaceRequired'), meta: { executionStarted: false } } };
  const { workspacePath, sseEmitter, signal, chatId } = context;
  const read = await gatedReadIntoBuffer(isAbsolute(name) ? name : resolve(workspacePath, name), { workspacePath, sseEmitter, signal, chatId },
    { maxBytes: MAX_IMAGE_BYTES, toolName: `image:${action}` });
  if (!read.ok) return { failure: { ok: false, output: read.output, error: read.error, meta: read.meta } };
  return { pictures: [{ label: basename(name), url: `data:image/${extname(name).slice(1).toLowerCase() || 'png'};base64,${read.buffer.toString('base64')}` }] };
}

async function viewPictures(args, context) {
  const { pictures, failure } = await findPictures(args, 'view', context);
  if (failure) return failure;
  const shown = pictures.slice(0, MAX_SHOWN), names = shown.map(row => row.label || 'unnamed').join(', ');
  // A connection that takes no pictures gets the words in them.
  if (context.pictures?.visible === false) {
    const texts = [];
    for (const row of shown) texts.push((await ocrImage(Buffer.from(row.url.slice(row.url.indexOf(',') + 1), 'base64'))).text || '(no text)');
    return { ok: true, output: `This connection cannot look at pictures. Text found in ${names}:\n\n${texts.join('\n\n')}` };
  }
  return { ok: true, output: `Shown below: ${names}${pictures.length > shown.length ? ` (the first ${shown.length} of ${pictures.length})` : ''}`,
    meta: { modelImages: await Promise.all(shown.map(row => shownPicture(row.url))), imageDetail: 'high' } };
}

async function editPictures(args, context) {
  const prompt = String(args.prompt || '').trim();
  if (!prompt) return { ok: false, output: 'Missing "prompt": say what to change and what to keep.', error: 'INVALID_PARAMS' };
  if (!context.pictures?.edit) return { ok: false, error: 'PICTURE_EDIT_UNAVAILABLE', output: 'Only the lead Agent of a conversation edits pictures.' };
  const { pictures, failure } = await findPictures(args, 'edit', context);
  if (failure) return failure;
  const { artifact, reply } = await context.pictures.edit({ prompt, pictures, signal: context.signal });
  if (!artifact) return { ok: false, output: reply, error: 'EDIT_FAILED' };
  return { ok: true, output: `Edited image: ${artifact.url}\n(saved to ${artifact.path})\n${reply}`,
    meta: { path: artifact.path, url: artifact.url, engine: artifact.engine, model: artifact.requestedModel, reportedModel: artifact.reportedModel, prompt } };
}

// ─── Tool definition ─────────────────────────────────────────────────────────

export const imageTool = {
  id: 'image',
  name: 'Image',
  description:
    'Image tool. ' +
    'ocr: extract text (zh/en/ja/ko). ' +
    'info: dimensions + format + EXIF. ' +
    'process: resize / rotate / grayscale / format convert. ' +
    'view: look again at a picture of this conversation. ' +
    'generate: a new picture from text; edit: change a picture. Only when the user wants one; both cost quota. The UI shows the result inline.',
  category: 'filesystem',
  // Self-description (tools/tool.js). `ocr` / `info` / `view` only read the input;
  // the others write into the workspace, so they run serially.
  isConcurrencySafe: true,
  concurrency: args => ['ocr', 'info', 'view'].includes(args?.action),
  capability: imageCapability,
  needsWorkspace: true,
  uiModule: args => ['generate', 'edit'].includes(args?.action) ? 'create' : 'files',
  inputKeys: ['action', 'path', 'reference', 'output', 'prompt'],
  // The publication layer requests file permission for explicit paths.
  requiresPermission: false,
  // Generate-by-diffusion takes real wall clock time:
  //   • sd.cpp on Apple Silicon: ~15–25s for SDXL @ 30 steps
  //   • MiniMax:                  ~5–20s HTTP + ~2s download
  //   • Codex OAuth (gpt-image-2): usually 30–60s, sometimes 90–120s
  // The engine layer also enforces its own 120s cap; 180s here is a safety
  // margin around the slower Codex path so the outer tool executor doesn't
  // preempt a healthy in-progress stream. An edit looks at the picture first,
  // which is a second request.
  timeout: 300_000,
  parametersSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['ocr', 'info', 'process', 'view', 'generate', 'edit'],
      },
      path: {
        type: 'string',
        description: 'Image file path. Requires file access. For a conversation picture use reference instead.',
      },
      reference: {
        type: 'string',
        description: 'view/edit only: exact name of a picture in this conversation. Omit both reference and path for the latest.',
      },
      output: {
        type: 'string',
        description:
          'process/generate: output path (.jpg / .png / .webp). Omit to save into the chat workspace.',
      },
      width:   { type: 'number',  description: 'process/generate: target width in px. Default 1024 for generate.' },
      height:  { type: 'number',  description: 'process/generate: target height in px. Default 1024 for generate.' },
      quality: { type: 'number',  description: 'process: output quality 1-100 (jpg/png/webp).' },
      rotate:  { type: 'number',  description: 'process: rotation angle in degrees.' },
      grayscale: { type: 'boolean', description: 'process: convert to grayscale.' },
      prompt:  { type: 'string',  description: 'generate: text description of the image. edit: what to change, and to keep the rest.' },
      negativePrompt: {
        type: 'string',
        description: 'generate (sdcpp only): things the image should avoid.',
      },
      engine: {
        type: 'string',
        enum: ['auto', 'sdcpp', 'minimax', 'codex-oauth', 'openai-api'],
        description:
          'generate: "auto" is the image service selected in Melo settings; the others use that one service only.',
      },
      steps: {
        type: 'number',
        description: 'generate (sdcpp only): sampling steps. Default 30, range 1-60.',
      },
      cfgScale: {
        type: 'number',
        description: 'generate (sdcpp only): classifier-free-guidance scale. Default 7.5, range 1-15.',
      },
      seed: {
        type: 'number',
        description: 'generate (sdcpp only): RNG seed for reproducible output. Omit for random.',
      },
      model: {
        type: 'string',
        description: 'generate (sdcpp only): absolute path to a .safetensors checkpoint. Overrides the configured default.',
      },
      aspectRatio: {
        type: 'string',
        enum: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
        description: 'generate (minimax only): output aspect ratio. Default "1:1". Ignored by sdcpp — use width/height instead.',
      },
    },
    required: ['action'],
  },
  examples: [
    { action: 'ocr', path: '/path/to/screenshot.png' },
    { action: 'info', path: '/path/to/photo.jpg' },
    { action: 'process', path: '/path/to/in.png', operation: 'resize', width: 800 },
    { action: 'generate', prompt: 'a cat sitting on a windowsill at sunset', width: 1024, height: 1024 },
  ],

  async run(args, context = {}) {
    const { action, path: inputPath, output } = args || {};
    const { workspacePath, config, signal, sseEmitter, chatId } = context;

    if (!action) {
      return { ok: false, output: 'Missing required: action.', error: 'INVALID_PARAMS' };
    }

    const outputApproval=output ? {chatId,sseEmitter,maxBytes:MAX_IMAGE_BYTES} : undefined;
    const publicationError=error=>{
      if (error.code==='FILE_OUTCOME_UNKNOWN') return fileReviewResult(error,
        {workspacePath,operationId:error.operationId,backupOperationId:error.backupOperationId});
      if ((error.imageProduced || ['IMAGE_OUTCOME_UNKNOWN','IMAGE_RESULT_UNCONFIRMED'].includes(error.code)) && action==='generate') return {
        ok:false,error:'IMAGE_OUTCOME_UNKNOWN',
        output:serverText('imageUnconfirmed'),
        meta:{operationId:error.operationId,backupOperationId:error.backupOperationId,
          code:'IMAGE_OUTCOME_UNKNOWN',executionStarted:true,published:false,outcome:'uncertain'},
      };
      if (error.imageNotStarted) return {ok:false,error:error.code || 'IMAGE_OUTPUT_DENIED',
        output:error.message,meta:{denied:true,executionStarted:false}};
      return null;
    };
    const minimaxApiKey=String(config?.minimaxApiKey || process.env.MINIMAX_API_KEY || '').trim();
    const minimaxGroupId=String(config?.minimaxGroupId || process.env.MINIMAX_GROUP_ID || '').trim() || undefined;
    if (output && !isAbsolute(output) && !workspacePath) return {ok:false,error:'WORKSPACE_REQUIRED',output:serverText('workspaceRequired'),meta:{executionStarted:false}};

    if (action === 'view') return viewPictures(args, context);
    if (action === 'edit') return editPictures(args, context);

    // ── generate (no input file required) ─────────────────────────────────
    if (action === 'generate') {
      const prompt = String(args?.prompt || '').trim();
      if (!prompt) {
        return { ok: false, output: 'Missing "prompt" for generate.', error: 'INVALID_PARAMS' };
      }

      const engineArg = String(args?.engine || 'auto').toLowerCase();
      const engines = resolveEngineOrder(engineArg, { config });

      // Resolve output path — explicit > workspace auto > error.
      // sd.cpp always writes PNG; MiniMax returns JPG.  Output extension is
      // decided per-engine below so the caller gets a sane default.
      //
      // `triedErrors` captures per-engine failures so the aggregate
      // "nothing worked" branch at the bottom can synthesize a useful
      // error. Each entry carries { engine, notConfigured, message } —
      // the `notConfigured` flag lets us promote the aggregate to
      // NOT_CONFIGURED when every engine bailed on "missing credentials"
      // (vs actually trying to generate and failing).
      const triedErrors = [];

      for (const engine of engines) {
        // Resolve "auto" before deciding whether this request is remote.
        const allowed = () => requestAllowsTool('image', context.requestContext?.requestToolPolicy, {...args,action,engine});
        const denied = () => ({ok:false, error:'REQUEST_TOOL_DENIED', output:'The user prohibited this image request.',
          meta:{denied:true,executionStarted:false}});
        if (!allowed()) return denied();
        // Default container per engine:
        //   sdcpp / codex-oauth → PNG (both emit PNG natively)
        //   minimax             → JPG (the MiniMax API returns JPEG)
        const ext = engine === 'minimax' ? '.jpg' : '.png';
        let outPath = resolveOutputPath(output, workspacePath);
        if (!outPath) outPath = await allocateWorkspaceOutputPath(workspacePath, ext);
        if (!outPath) {
          return {
            ok: false,
            output: 'No workspace available and no "output" path provided.',
            error: 'NO_OUTPUT_PATH',
          };
        }
        const publication = {workspacePath,outputApproval,allowed};

        try {
          if (engine === 'sdcpp') {
            const { generateWithSdcpp, defaultMeloHomeDir } = await import('../../images/sdcppEngine.js');
            // The executor already resolved the real MELO_HOME for this
            // request; the private ~/.melo fallback only applies when a caller
            // bypassed the executor entirely (audit A-11).
            const homeDir = config?.meloHomeDir || context?.meloHome || defaultMeloHomeDir(context?.projectRoot);
            if (!allowed()) return denied();
            const result = await generateWithSdcpp({
              prompt,
              negativePrompt: args?.negativePrompt,
              outputPath: outPath, ...publication,
              config,
              homeDir,
              model: args?.model,
              steps: args?.steps,
              cfgScale: args?.cfgScale,
              seed: args?.seed,
              width: args?.width,
              height: args?.height,
              signal,
            });
            const url = signWorkspaceFileUrl(result.path);
            return {
              ok: true,
              output:
                `Generated image: ${url}\n` +
                `(saved to ${result.path}, ${(result.bytes / 1024).toFixed(1)} KB, ${result.mimeType}, engine=sdcpp)`,
              meta: {
                path: result.path,
                contentSha256:result.contentSha256, backupOperationId:result.backupOperationId,
                url,
                bytes: result.bytes,
                mimeType: result.mimeType,
                prompt,
                engine: 'sdcpp',
                model: result.model,
              },
            };
          }

          if (engine === 'openai-api') {
            const settings=imageSettings(config);
            if (!allowed()) return denied();
            const result = await withImageOutput(outPath,{...publication,signal},()=>generateApiImage({
              connection:imageConnection(config,{...settings,engine}),prompt,quality:settings.quality,size:settings.size,signal,
            }));
            const url=signWorkspaceFileUrl(outPath);
            return {ok:true,output:`Generated image: ${url}\nRequested model: ${result.requestedModel}; reported model: ${result.reportedModel || 'not reported'}`,meta:{path:outPath,url,bytes:result.bytes,contentSha256:result.contentSha256,backupOperationId:result.backupOperationId,mimeType:result.mimeType,engine,model:result.requestedModel,reportedModel:result.reportedModel}};
          }
          if (engine === 'codex-oauth') {
            // Codex OAuth image tool. We pass the same `signal` through; the
            // engine layer also enforces its own 120s timeout. The engine
            // throws with err.code === 'NOT_CONFIGURED' when the user isn't
            // signed into Codex, so we route that to a fallthrough rather
            // than a hard error (matches the minimax branch below).
            try {
              const { generateAndSaveImageViaCodex } = await import('../../images/codexImageEngine.js');
              if (!allowed()) return denied();
              const result = await generateAndSaveImageViaCodex({
                prompt,
                model: imageSettings(config).codexModel,
                quality: imageSettings(config).quality,
                outputPath: outPath, ...publication,
                signal,
              });
              const url = signWorkspaceFileUrl(result.path);
              return {
                ok: true,
                output:
                  `Generated image: ${url}\n` +
                  `(saved to ${result.path}, ${(result.bytes / 1024).toFixed(1)} KB, ${result.mimeType}, engine=codex-oauth, model=${result.model})\nRequested quality: ${result.requestedQuality}; reported quality: ${result.reportedQuality || 'not reported'}`,
                meta: {
                  path: result.path,
                  contentSha256:result.contentSha256, backupOperationId:result.backupOperationId,
                  url,
                  bytes: result.bytes,
                  mimeType: result.mimeType,
                  prompt,
                  engine: 'codex-oauth',
                  model: result.model, reportedModel: result.reportedModel,
                  requestedQuality: result.requestedQuality, reportedQuality: result.reportedQuality,
                },
              };
            } catch (e) {
              // NOT_CONFIGURED → treat like minimax-without-apiKey so `auto`
              // falls through to the next engine. GENERATE_FAILED bubbles
              // up through the surrounding try/catch as a regular error.
              if (e?.code === 'NOT_CONFIGURED') {
                triedErrors.push({
                  engine: 'codex-oauth',
                  notConfigured: true,
                  message: e.message,
                });
                continue;
              }
              throw e;
            }
          }

          // engine === 'minimax'
          const apiKey = minimaxApiKey;
          if (!apiKey) {
            triedErrors.push({
              engine: 'minimax',
              notConfigured: true,
              message: 'missing minimaxApiKey (pass via config or MINIMAX_API_KEY env)',
            });
            continue;
          }
          const groupId = minimaxGroupId;
          const aspectRatio = args?.aspectRatio || '1:1';
          const { generateAndSaveImage } = await import('../../images/imageGen.js');
          if (!allowed()) return denied();
          const result = await generateAndSaveImage({
            prompt,
            aspectRatio,
            apiKey,
            groupId,
            outputPath: outPath, ...publication,
            signal,
          });
          const url = signWorkspaceFileUrl(result.path);
          return {
            ok: true,
            output:
              `Generated image: ${url}\n` +
              `(saved to ${result.path}, ${(result.bytes / 1024).toFixed(1)} KB, ${result.mimeType}, engine=minimax)`,
            meta: {
              path: result.path,
              contentSha256:result.contentSha256, backupOperationId:result.backupOperationId,
              url,
              bytes: result.bytes,
              mimeType: result.mimeType,
              prompt,
              aspectRatio,
              engine: 'minimax',
            },
          };
        } catch (e) {
          if (e?.code === 'REQUEST_TOOL_DENIED') return denied();
          const interrupted=publicationError(e);
          if (interrupted) return interrupted;
          if (signal?.aborted) return { ok: false, error: 'ABORTED', output: 'Image generation stopped.', meta: { aborted: true } };
          // Treat NOT_CONFIGURED (Codex) and NOT_INSTALLED (sd.cpp: missing
          // binary/model) as the same class of "engine not set up on this
          // machine" failure — both are things the user fixes by
          // installing/authenticating, not by debugging a runtime error.
          const isSetupFailure = e?.code === 'NOT_CONFIGURED' || e?.code === 'NOT_INSTALLED';
          triedErrors.push({
            engine,
            notConfigured: isSetupFailure,
            message: e.message,
          });
          // If the user forced a specific engine, don't fall through.
          if (engineArg === engine) {
            return {
              ok: false,
              output: `Image generation failed (${engine}): ${e.message}`,
              error: e.code || 'GENERATE_FAILED',
            };
          }
          // auto-fallback to the next engine
          continue;
        }
      }

      // Every engine bailed.  Aggregate reporting:
      //   • if 100% of attempts were NOT_CONFIGURED, surface NOT_CONFIGURED
      //     so the UI can prompt the user to connect a credential (vs
      //     a generic "it failed" that hides the real fix);
      //   • otherwise fall back to GENERATE_FAILED.
      const allMisconfig =
        triedErrors.length > 0 && triedErrors.every(item => item.notConfigured);
      const summary = triedErrors
        .map(item => `${item.engine}: ${item.message}`)
        .join(' | ');
      if (allMisconfig) {
        // Hint which engines the user can enable — keep the list of engine
        // names compact so the UI can pattern-match for "MiniMax" / "Codex"
        // / "sd.cpp" without string gymnastics.
        const engineList = triedErrors.map(item => item.engine).join(', ');
        return {
          ok: false,
          output:
            `Image generation has no configured engine available. ` +
            `Connect one of: ${engineList}. Details: ${summary}. ` +
            `MiniMax needs minimaxApiKey; Codex OAuth needs an active login; ` +
            `sd.cpp needs a local model file.`,
          error: 'NOT_CONFIGURED',
        };
      }

      return {
        ok: false,
        output: `Image generation failed on all engines. Tried: ${summary}`,
        error: 'GENERATE_FAILED',
      };
    }

    // ── ocr / info / process — all need a valid input path ─────────────────
    // Phase 2C (2026-05-04): only gate-read for KNOWN actions that
    // actually consume the file. Otherwise an unknown action would
    // trigger a UI prompt for nothing — and the original "INVALID_
    // ACTION" branch below would never be reached.
    const READING_ACTIONS = new Set(['ocr', 'info', 'process']);
    if (!READING_ACTIONS.has(action)) {
      return { ok: false, output: `Unknown action "${action}".`, error: 'INVALID_ACTION' };
    }
    if (!inputPath) {
      return { ok: false, output: 'Missing required: path.', error: 'INVALID_PARAMS' };
    }
    if (!isAbsolute(inputPath) && !workspacePath) return {ok:false,error:'WORKSPACE_REQUIRED',output:serverText('workspaceRequired'),meta:{executionStarted:false}};
    const absPath = isAbsolute(inputPath) ? inputPath : resolve(workspacePath, inputPath);

    // Gate the input image read once. atomicOpenLeaf+S_ISREG+size
    // cap all happen inside gatedReadIntoBuffer; the Buffer is what
    // sharp / tesseract consume — no library re-opens the path, so
    // the post-approval TOCTOU window is closed.
    const gated = await gatedReadIntoBuffer(absPath, { workspacePath, sseEmitter, signal, chatId }, {
      maxBytes: MAX_IMAGE_BYTES,
      toolName: `image:${action}`,
    });
    if (!gated.ok) {
      return { ok: false, output: gated.output, error: gated.error, meta: gated.meta };
    }
    const inputBuffer = gated.buffer;

    if (action === 'ocr') {
      try {
        const result = await ocrImage(inputBuffer);
        if (!result.text) return { ok: true, output: '(No text detected in image)', meta: result };
        return {
          ok: true,
          output: `**OCR Result** (confidence: ${result.confidence.toFixed(1)}%, ${result.lines} lines):\n\n${result.text}`,
          meta: result,
        };
      } catch (e) {
        return { ok: false, output: `OCR failed: ${e.message}`, error: 'OCR_FAILED' };
      }
    }

    if (action === 'info') {
      try {
        const meta = await getImageMeta(inputBuffer);
        const lines = [
          `**File:** ${basename(absPath)}`,
          `**Dimensions:** ${meta.width} × ${meta.height}`,
          `**Format:** ${meta.format}`,
          `**Color space:** ${meta.space} (${meta.channels}ch${meta.hasAlpha ? ', alpha' : ''})`,
          `**Size:** ${(meta.size / 1024).toFixed(1)} KB`,
          meta.density ? `**DPI:** ${meta.density}` : '',
          `**EXIF:** ${meta.exif}`,
        ].filter(Boolean);
        return { ok: true, output: lines.join('\n'), meta };
      } catch (e) {
        return { ok: false, output: `Metadata failed: ${e.message}`, error: 'META_FAILED' };
      }
    }

    if (action === 'process') {
      const { width, height, quality, rotate, grayscale } = args;

      // Pick output path — explicit wins; otherwise auto into workspace using
      // the input's extension. Returns null if neither is usable.
      let outPath = resolveOutputPath(output, workspacePath);
      if (!outPath) {
        const ext = extname(absPath) || '.png';
        outPath = await allocateWorkspaceOutputPath(workspacePath, ext);
      }
      if (!outPath) {
        return {
          ok: false,
          output: 'No workspace available and no "output" path provided.',
          error: 'NO_OUTPUT_PATH',
        };
      }


      try {
        const allowed = () => requestAllowsTool('image',context.requestContext?.requestToolPolicy,args);
        const result = await withImageOutput(outPath,{workspacePath,outputApproval,signal,allowed},
          () => processImage(inputBuffer, outPath, { width, height, quality, rotate, grayscale }));
        // Only mint a signed URL when the output lives under the workspace —
        // for explicit external paths the user asked for a file, not a URL.
        let url = null;
        if (workspacePath && result.path.startsWith(resolve(workspacePath) + '/')) {
          try { url = signWorkspaceFileUrl(result.path); } catch { /* best-effort */ }
        }
        const label = url
          ? `Image: ${url}\n(saved to ${result.path}, ${result.width}×${result.height}, ${result.format}, ${(result.size / 1024).toFixed(1)} KB)`
          : `Image saved: ${result.path} (${result.width}×${result.height}, ${result.format}, ${(result.size / 1024).toFixed(1)} KB)`;
        return {
          ok: true,
          output: label,
          meta: { ...result, url },
        };
      } catch (e) {
        return publicationError(e) || { ok: false, output: `Process failed: ${e.message}`, error: 'PROCESS_FAILED' };
      }
    }
  },
};
