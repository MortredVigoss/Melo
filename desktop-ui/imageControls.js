import { notify } from './feedback.js';
import { PROVIDER_DEFAULTS } from '../shared/agent/providerDefaults.js';
import { t, ui } from './i18n.js';
import { EditSession, renderEditActions, paintEditActions } from './settingsEdit.js';
import { nameAndNote, settingRow } from './settingRow.js';
const settingsEdit = new EditSession();
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
let draft = null,
  optionsOpen = false,
  settingsDraft = null,
  status = '',
  busy = false;
// Keep pending options with the conversation, including navigation via
// search, deep links and new-chat creation. The overview owns a distinct draft.
const pendingImages = new Map();
// An untouched options panel is view state. It is not a request to send
// image parameters and must not replace a plain chat or team retry.
const previewOnly = new WeakSet();
const configured = value => value && !previewOnly.has(value) ? value : null;
export function peekImageTask(owner = draftOwner) {
  const value = configured(owner === draftOwner ? draft : pendingImages.get(owner));
  return value ? structuredClone(value) : null;
}
let draftOwner = null;
export function hasImageDraft(owner) {
  return owner === draftOwner ? Boolean(configured(draft)) : pendingImages.has(owner);
}
export function forgetImageDraft(owner) {
  pendingImages.delete(owner);
  if (owner === draftOwner) clearImageTask();
}
let heldImages = () => [];
let invalidateRetry = () => {};
export function resetImageDrafts(held = () => [], invalidate = () => {}) {
  invalidateRetry = invalidate;
  heldImages = held;
  pendingImages.clear();
  clearImageTask();
  draftOwner = null;
}
// Only accept a new mask if the unsent masks fit. Never silently remove an
// existing mask (that could turn a local edit into a whole-image edit).
export function maskFits(value, replacing = draft) {
  let size = value.length;
  for (const item of new Set([draft, ...pendingImages.values(), ...heldImages()])) {
    if (item && item !== replacing) size += item.mask?.length || 0;
  }
  return size <= 32 * 1024 * 1024;
}
export function selectImageDraft(owner) {
  owner = owner || null;
  if (owner === draftOwner) return;
  if (configured(draft)) pendingImages.set(draftOwner, draft);
  draftOwner = owner;
  draft = pendingImages.get(owner) ?? null;
  pendingImages.delete(owner);
  optionsOpen = false;
}

export function imageTaskForSend(prepared, owner) {
  // Replays, prepared tasks and voice turns may only send explicit options.
  if (prepared) return prepared.imageTask ?? null;
  return consumeImageTask(owner, {configuredOnly:true});
}

const opts = (items, value) =>
  items
    .map(
      ([id, label]) =>
        ui`<option value="${esc(id)}" ${id === value ? 'selected' : ''}>${esc(label)}</option>`,
    )
    .join('');
const profiles = (config, apiOnly = false) =>
  (config.llmConnections?.profiles || [])
    .filter(
      (p) => !apiOnly || (p.authMode === 'api-key' && p.apiProtocol !== 'anthropic' && p.hasKey),
    )
    .map((p) => [p.id, `${p.name} · ${p.model || t("未选模型")}`]);
const defaults = {
  engine: 'codex-oauth',
  profileId: '',
  model: PROVIDER_DEFAULTS.media.image,
  codexModel: PROVIDER_DEFAULTS.chat.codex,
  visionProfileId: '',
  detail: 'auto',
  quality: 'high',
  size: 'auto',
  previews: false,
  inspectEdits: false,
};
const settingsFor = (config) => ({
  ...defaults,
  engine:
    config.imageEngine === 'auto' || config.imageEngine === 'codex'
      ? 'codex-oauth'
      : config.imageEngine || defaults.engine,
  codexModel:
    config.authMode === 'codex' ? config.model || defaults.codexModel : defaults.codexModel,
  ...config.imageSettings,
});
export function renderImageSettings(config) {
  const value = settingsDraft || settingsFor(config);
  const row = (key, text, notes, control) => {
    const words = nameAndNote(text);
    return settingRow({ id: 'image-' + key, label: words.label, notes: [...words.notes, ...notes], control });
  };
  const choice = (key, text, options, chosen, ...notes) =>
    row(key, text, notes, (names) => `<select class="config-select" data-image-setting="${key}" ${names}>${opts(options, chosen)}</select>`);
  const field = (key, text, content, placeholder = '') =>
    row(key, text, [], (names) => `<input class="config-input" data-image-setting="${key}" ${names} value="${esc(content)}" placeholder="${esc(placeholder)}">`);
  const toggle = (key, text) =>
    row(key, text, [], (names) => `<input type="checkbox" data-image-setting="${key}" ${names} ${value[key] ? 'checked' : ''}>`);
  return ui`<section class="surface-card settings-card image-settings"><h2 class="pane-title">图片能力</h2><p class="page-kicker">识图连接与图片生成服务独立选择。API 使用对应账户额度；没有权限或参数不支持时会报告失败。</p>${renderEditActions(settingsEdit,{prefix:'image-settings'})}<fieldset class="settings-connection-fields" ${!settingsEdit.editing||busy?'disabled':''}>
    ${choice('visionProfileId', t('视觉模型'), [['', t("沿用当前对话模型")], ...profiles(config)], value.visionProfileId)}
    ${choice(
      'engine',
      t('图片生成服务'),
      [
        ['codex-oauth', 'ChatGPT / Codex OAuth'],
        ['openai-api', t("OpenAI Images 兼容 API")],
        ['sdcpp', t("本地 sd.cpp")],
        ['minimax', 'MiniMax API'],
      ],
      value.engine,
      value.engine !== 'openai-api' && t('当前通道按实际返回展示预览。质量和尺寸按选择请求，最终以服务返回为准；局部遮罩需使用支持遮罩的图像 API。'),
    )}
    ${['codex-oauth', 'openai-api'].includes(value.engine) ? choice(
            'quality',
            t('质量'),
            [
              ['auto', t("自动")],
              ['low', t("低")],
              ['medium', t("中")],
              ['high', t("高")],
            ],
            value.quality,
          ) + choice(
            'size',
            t('尺寸'),
            [
              ['auto', t("自动")],
              ['1024x1024', t("标准 · 正方形")],
              ['1536x1024', t("标准 · 横向")],
              ['1024x1536', t("标准 · 纵向")],
              ['2048x2048', t("2K · 正方形")],
              ['2560x1440', t("2K · 横向")],
              ['1440x2560', t("2K · 纵向")],
              ['2816x2816', t("4K 实验 · 正方形")],
              ['3824x2144', t("4K 实验 · 横向")],
              ['2144x3824', t("4K 实验 · 纵向")],
            ],
            value.size,
            t("2K、4K 更慢、用量更高；4K 为实验尺寸，效果可能不稳定。若通道不接受所选尺寸，会按服务默认尺寸生成并注明实际像素。"),
          ) : ''}
    ${value.engine === 'codex-oauth' ? field('codexModel', t('图片请求使用的语言模型'), value.codexModel, PROVIDER_DEFAULTS.chat.codex) : ''}
    ${value.engine === 'openai-api' ? choice('profileId', t('图像 API 连接'), [['', t("请选择已保存的 API 连接")], ...profiles(config, true)], value.profileId)
      + field('model', t('图像模型 ID'), value.model)
      + toggle('previews', t('请求生成中的预览（可能增加用量；通道需支持流式图像）')) : ''}
    ${toggle('inspectEdits', t('改图后核对修改与保留项（每张额外一次视觉请求，不自动重生成）'))}
    </fieldset><p role="status" aria-live="polite">${esc(status)}</p>
  </section>`;
}
// The popover belongs to the menu. Its inputs stay mounted so the next
// explicit send can still validate a collapsed draft.
export function setImageOptionsOpen(open, doc = globalThis.document) {
  optionsOpen = Boolean(open && draft);
  syncImageOptions(doc);
}
export function syncImageOptions(doc) {
  const button = doc?.querySelector?.('[data-action="image-task-toggle"]');
  const fields = doc?.querySelector?.('.image-task-fields');
  if (fields && fields.hidden === optionsOpen) fields.hidden = !optionsOpen;
  if (button && button.getAttribute('aria-expanded') !== String(optionsOpen)) {
    button.setAttribute('aria-expanded', String(optionsOpen));
    button.textContent = optionsOpen ? t("收起图片选项") : t("图片选项");
  }
}

export function renderImageTaskControls(attachments = [], owner = draftOwner) {
  selectImageDraft(owner);
  const images = attachments.filter((a) => a.kind === 'image');
  if (draft) {
    draft.references = draft.references.filter((r) => images.some((a) => a.id === r.attachmentId));
    if (draft.mask && draft.maskSourceId !== images[0]?.id) {
      invalidateRetry(draftOwner);
      delete draft.mask;
      delete draft.maskSourceId;
    }
  }
  return ui`<div class="image-task-options" data-neural-key="image-options:${esc(JSON.stringify(draftOwner))}"><button type="button" class="small-button" data-action="image-task-toggle" aria-expanded="${optionsOpen}">${optionsOpen ? t("收起图片选项") : t("图片选项")}</button>${
    draft
      ? ui`<div class="image-task-fields" ${optionsOpen ? '' : 'hidden'}>
    <label>数量<input form="image-task-settings" type="number" min="1" max="20" data-image-task="count" placeholder="按要求，默认 1" value="${esc(draft.count ?? '')}"></label>
    <label>输入精度<select form="image-task-settings" data-image-task="detail">${opts(
            [
              ['auto', t("模型默认")],
              ['high', t("高清")],
              ['original', t("原图细节（模型需支持）")],
            ],
            draft.detail,
          )}</select></label><label><input form="image-task-settings" type="checkbox" data-image-task="ocr" ${draft.ocr ? 'checked' : ''}> OCR 交叉核对文字</label>
    ${images
      .map((a) => {
        const ref = draft.references.find((r) => r.attachmentId === a.id) || { role: 'reference' };
        return ui`<div class="image-reference-row"><span title="${esc(a.title || t("参考图"))}">${esc(a.title || t("参考图"))}</span><select form="image-task-settings" aria-label="参考图用途" data-image-reference="${esc(a.id)}">${opts(
          [
            ['reference', t("原图参考")],
            ['subject', t("主体与身份")],
            ['style', t("风格")],
            ['composition', t("构图")],
          ],
          ref.role,
        )}</select>${images.length ? ui`<details><summary>只查看指定区域（百分比）</summary>${['x', 'y', 'width', 'height'].map((k, i) => ui`<label>${[t("左"), t("上"), t("宽"), t("高")][i]}<input form="image-task-settings" type="number" min="0" max="100" step="any" required data-image-crop="${k}" data-image-reference-id="${esc(a.id)}" value="${ref.crop?.[k] ?? (i < 2 ? 0 : 100)}"></label>`).join('')}</details>` : ''}</div>`;
      })
      .join('')}
    ${images.length ? ui`<div class="inline-actions"><button type="button" class="small-button" data-action="image-mask">${draft.mask ? t("重画局部遮罩") : t("绘制局部遮罩")}</button>${draft.mask ? ui`<button type="button" class="small-button" data-action="image-mask-clear">移除遮罩</button><span>仅修改透明区域</span>` : ''}</div>` : ''}
    ${draft.action !== 'analyze' ? ui`<label><input form="image-task-settings" type="checkbox" data-image-task="inspect" ${draft.inspect ? 'checked' : ''}> 核对生成结果（每张额外一次视觉请求，不自动重生成）</label>` : ''}
    <button type="button" class="small-button" data-action="image-task-clear">${t("清空")}</button>
    <p class="list-row-meta">${draft.action === 'analyze' ? t("原图保留，裁切只用于本次识别。") : t('保留你的完整要求，区分修改目标与保留项。核对是模型判断，结果会随图片显示；不自动重生成或跨平台重试。')}</p>
  </div>`
      : ''
  }</div>`;
}
// These fields belong to a separate draft. A disabled default submitter
// prevents Enter on a number field from implicitly submitting the chat.
export function validateImageDraft(doc = globalThis.document) {
  if (!draft) return true;
  const fields = doc?.querySelector?.('.image-task-fields');
  for (const input of fields?.querySelectorAll('input') || []) input.setCustomValidity('');
  let invalid;
  if (draft.count != null && (!Number.isInteger(draft.count) || draft.count < 1 || draft.count > 20)) {
    invalid = fields?.querySelector('[data-image-task=count]');
    if (!invalid) return false;
    invalid.setCustomValidity(t('请输入 1 到 20 之间的整数。'));
  }
  for (const ref of draft.references || []) {
    if (invalid || !ref.crop) continue;
    const { x, y, width, height } = ref.crop;
    const key = !Number.isFinite(x) || x < 0 || x >= 100 ? 'x'
      : !Number.isFinite(y) || y < 0 || y >= 100 ? 'y'
      : !Number.isFinite(width) || width <= 0 || x + width > 100 ? 'width'
      : !Number.isFinite(height) || height <= 0 || y + height > 100 ? 'height' : '';
    if (!key) continue;
    invalid = [...(fields?.querySelectorAll('[data-image-crop]') || [])].find(input =>
      input.dataset.imageReferenceId === ref.attachmentId && input.dataset.imageCrop === key);
    if (!invalid) return false;
    invalid.setCustomValidity(t('裁切区域必须在图片范围内。'));
  }
  invalid ??= fields?.querySelector('input:invalid');
  if (!invalid) return true;
  setImageOptionsOpen(true, doc);
  for (let node = invalid.parentElement; node; node = node.parentElement) {
    if (node.matches('details')) node.open = true;
  }
  invalid.dispatchEvent(new Event('melo:reveal-image-draft', { bubbles: true }));
  // Wait for the tools and image popovers to join the top layer.
  doc.defaultView.requestAnimationFrame(() => doc.defaultView.requestAnimationFrame(() => {
    if (!invalid.isConnected || invalid.validity.valid) return;
    invalid.focus();
    invalid.reportValidity();
  }));
  return false;
}

// Controls and natural-intent callers can inspect the default auto form.
// Only explicit options belong in a request or a parked recovery draft.
export function consumeImageTask(owner = draftOwner, {configuredOnly = false} = {}) {
  if (owner !== draftOwner) {
    const value = pendingImages.get(owner);
    pendingImages.delete(owner);
    return value ? structuredClone(value) : null;
  }
  const source = configuredOnly ? configured(draft) : draft;
  const value = source ? structuredClone(source) : null;
  draft = null;
  optionsOpen = false;
  return value;
}
export function restoreImageTask(value, owner = draftOwner, onlyIfEmpty = false) {
  const restored = value ? { ...structuredClone(value), action: 'auto' } : null;
  if (owner !== draftOwner) {
    if (onlyIfEmpty && pendingImages.has(owner)) return;
    if (restored) pendingImages.set(owner, restored);
    else pendingImages.delete(owner);
    return;
  }
  if (onlyIfEmpty && draft) return;
  optionsOpen = false;
  draft = restored;
}
export function clearImageTask() {
  invalidateRetry(draftOwner);
  optionsOpen = false;
  draft = null;
}
export function handleImageInput(target, config) {
  if (target.dataset.imageTask || target.dataset.imageCrop) {
    for (const field of target.closest?.('.image-task-fields')?.querySelectorAll('input') || []) field.setCustomValidity('');
  }
  if (target.dataset.imageSetting) {
    if (!settingsEdit.editing || busy) return true;
    settingsEdit.change();
    const bar=target.closest?.('.image-settings')?.querySelector('.settings-edit-toolbar');
    paintEditActions(bar,settingsEdit,{prefix:'image-settings'});
    settingsDraft ||= settingsFor(config);
    settingsDraft[target.dataset.imageSetting] =
      target.type === 'checkbox' ? target.checked : target.value;
    return true;
  }
  if (!draft) return false;
  if (target.dataset.imageTask) {
    previewOnly.delete(draft);
    draft[target.dataset.imageTask] =
      target.type === 'checkbox'
        ? target.checked
        : target.dataset.imageTask === 'count'
          ? target.value
            ? Number(target.value)
            : undefined
          : target.value;
    return true;
  }
  const id = target.dataset.imageReference || target.dataset.imageReferenceId;
  if (id) {
    previewOnly.delete(draft);
    let ref = draft.references.find((r) => r.attachmentId === id);
    if (!ref) {
      ref = { attachmentId: id, role: 'reference' };
      draft.references.push(ref);
    }
    if (target.dataset.imageCrop) {
      ref.crop ||= { x: 0, y: 0, width: 100, height: 100 };
      ref.crop[target.dataset.imageCrop] = Number(target.value);
    } else ref.role = target.value;
    return true;
  }
  return false;
}
export async function handleImageAction(action, { config, attachments, api, render, refresh }) {
  if (!action.startsWith('image-')) return false;
  if (action === 'image-task-toggle') {
    if (!draft) {
      draft = {action:'auto', references:[], detail:'auto'};
      previewOnly.add(draft);
    }
    optionsOpen = !optionsOpen;
  }
  if (action === 'image-task-clear') clearImageTask();
  if (action === 'image-mask-clear' && draft) {
    invalidateRetry(draftOwner);
    delete draft.mask;
    delete draft.maskSourceId;
  }
  if (action.startsWith('image-settings-') && busy) return true;
  if (action === 'image-settings-edit') { settingsEdit.begin();status=''; }
  if (action === 'image-settings-cancel') { settingsEdit.cancel();settingsDraft=null;status='';globalThis.document?.querySelector('.image-settings fieldset')?.remove(); }
  if (action === 'image-settings-save') {
    if (!settingsEdit.start()) return true;
    busy = true;
    status = t("正在保存…");
    render();
    try {
      await api('/api/settings/model', {
        method: 'POST',
        body: { imageSettings: settingsDraft || settingsFor(config) },
      });
      settingsDraft = null;
      settingsEdit.saved();
      status = t("已保存；下一次图片任务使用这些设置。");
      await refresh();
    } catch (e) {
      if(settingsEdit.status!=='saved')settingsEdit.failed(e);
      status = e.message;
    } finally {
      busy = false;
    }
  }
  if (action === 'image-mask' && draft) {
    if ((config.imageSettings?.engine || 'codex-oauth') !== 'openai-api') {
      status = t('局部遮罩需要图像 API，请先在「系统 → 模型」中选择。');
      notify({level:'error',text:status});
      render();
      return true;
    }
    const source = attachments.find((a) => a.kind === 'image');
    if (!source) {
      notify({level:'error',text:t("请先附加要修改的原图。")});
      render();
      return true;
    }
    const owner = draft, ownerId = draftOwner;
    const value = await drawMask(source.url);
    if ((draftOwner === ownerId ? draft : pendingImages.get(ownerId)) !== owner) return true;
    if (value && owner && !maskFits(value, owner)) {
      notify({level:'error',text:t('遮罩未保存。请先发送或清除其他对话中未使用的遮罩。')});
    } else if (value && owner) {
      if (owner.mask !== value) invalidateRetry(ownerId);
      previewOnly.delete(owner);
      owner.mask = value;
      owner.maskSourceId = source.id;
    }
  }
  render();
  return true;
}
async function drawMask(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  if (img.naturalWidth * img.naturalHeight > 20_000_000)
    throw new Error(t('局部编辑原图过大，请先缩小至 2000 万像素以内。'));
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'image-mask-dialog';
    dialog.innerHTML =
      ui`<h3 class="subsection-title">涂抹要修改的区域</h3><p>粉色涂抹处会变成透明遮罩；第一张参考图作为编辑原图。</p><div class="image-mask-surface"></div><div class="inline-actions"><button data-mask-save>使用遮罩</button><button data-mask-cancel>取消</button><button data-mask-clear>清空</button></div>`;
    const area = dialog.querySelector('.image-mask-surface');
    area.append(img);
    const overlay = document.createElement('canvas'),
      mask = document.createElement('canvas');
    overlay.width = mask.width = img.naturalWidth;
    overlay.height = mask.height = img.naturalHeight;
    area.append(overlay);
    const ctx = overlay.getContext('2d'),
      m = mask.getContext('2d');
    let painting = false,
      previous = null,
      painted = false;
    const reset = () => {
      ctx.clearRect(0, 0, overlay.width, overlay.height);
      m.globalCompositeOperation = 'source-over';
      m.fillStyle = '#000';
      m.fillRect(0, 0, mask.width, mask.height);
      m.globalCompositeOperation = 'destination-out';
      painted = false;
    };
    reset();
    const point = (e) => {
      const r = overlay.getBoundingClientRect();
      return {
        x: ((e.clientX - r.left) * overlay.width) / r.width,
        y: ((e.clientY - r.top) * overlay.height) / r.height,
      };
    };
    const draw = (e) => {
      if (!painting) return;
      const p = point(e);
      for (const c of [ctx, m]) {
        c.lineWidth = overlay.width / 24;
        c.lineCap = 'round';
        c.strokeStyle = c === ctx ? 'rgba(177,102,184,.55)' : '#000';
        c.beginPath();
        c.moveTo(previous?.x ?? p.x, previous?.y ?? p.y);
        c.lineTo(p.x + (previous ? 0 : 0.01), p.y);
        c.stroke();
      }
      previous = p;
      painted = true;
    };
    overlay.onpointerdown = (e) => {
      painting = true;
      previous = null;
      overlay.setPointerCapture(e.pointerId);
      draw(e);
    };
    overlay.onpointermove = draw;
    overlay.onpointerup = () => {
      painting = false;
      previous = null;
    };
    overlay.onpointercancel = overlay.onpointerup;
    const close = (value) => {
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    dialog.querySelector('[data-mask-clear]').onclick = reset;
    dialog.querySelector('[data-mask-cancel]').onclick = () => close(null);
    dialog.querySelector('[data-mask-save]').onclick = () => {
      if (painted) close(mask.toDataURL('image/png'));
    };
    dialog.oncancel = (e) => {
      e.preventDefault();
      close(null);
    };
    document.body.append(dialog);
    dialog.showModal();
  });
}
