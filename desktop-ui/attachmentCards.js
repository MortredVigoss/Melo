import { t, ui } from './i18n.js';
import { videoExtraction } from './videoKnowledge.js';
export function renderAttachmentCards(message, { savedVideoKnowledge = {}, escapeHtml, truncate, icon, attachmentLabel, isPdfAttachment, describeAudioExtractionStatus, describeVideoExtractionStatus, extractTextUrls = () => [] }) {
  const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
  if (!attachments.length) {
    return '';
  }

  const extractedMedia = Array.isArray(message?.extractedMedia) ? message.extractedMedia : [];
  const compactPreviewText = value =>
    String(value || '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line =>
        line &&
        !/^source:\s*/i.test(line) &&
        !/^\[note:/i.test(line) &&
        !/^preview image:\s*/i.test(line),
      )
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

  const previewForAttachment = attachment => {
    const url = String(attachment?.url || '').trim();
    return extractedMedia.find(entry => {
      if (!entry || typeof entry !== 'object') return false;
      if (attachment?.id && entry.attachmentId === attachment.id) return true;
      const meta = entry.metadata || {};
      return [meta.url, meta.originalUrl].some(candidate => String(candidate || '').trim() === url);
    }) || null;
  };

  const renderLinkAttachmentCard = attachment => {
    // Repair old auto-promoted Markdown URLs at render time without rewriting
    // saved messages or altering arbitrary URLs that contain parentheses.
    const rawUrl = String(attachment.url || '');
    const content = String(message.content || '');
    const originalUrl = extractTextUrls(content).find(url => rawUrl.startsWith(`${url})`) && content.includes(`](${url})`));
    if (originalUrl) {
      attachment = { ...attachment, url: originalUrl, title: attachment.title === rawUrl.replace(/^https?:\/\//i, '').slice(0, 120) ? originalUrl.replace(/^https?:\/\//i, '') : attachment.title };
    }
    const preview = previewForAttachment(attachment);
    const meta = preview?.metadata || {};
    const title = meta.title || attachmentLabel(attachment);
    const body = preview?.text
      ? compactPreviewText(preview.text)
      : '';
    const previewText = body || t('已提取可读的预览。点击打开原网页。');
    const imageUrl = /^https?:\/\//i.test(String(meta.previewImage || ''))
      ? String(meta.previewImage)
      : '';
    const source = String(meta.source || '').toLowerCase();
    const previewStatus = (() => {
      if (!preview) return t('只有链接');
      if (meta.directMediaExtractionSucceeded) return t('已解析音视频内容');
      if (meta.directMediaExtractionAttempted) return t('已读取预览，音视频内容无法解析');
      if (source === 'pdf-parse') return t('已提取 PDF 文字');
      if (source === 'readability') return t('已提取正文');
      if (source.includes('yt-dlp')) return t('已提取视频信息');
      if (source.includes('browser:')) return t('已从浏览器提取预览');
      if (source.includes('douyin-ssr')) return t('已提取分享预览和页面文字');
      if (source.includes('share-preview')) return t('已提取分享预览');
      if (source.includes('opengraph')) return t('已提取网页预览');
      return t('已提取预览');
    })();
    const metaLine = [meta.author, meta.siteName, previewStatus].filter(Boolean).join(' · ');
    const cardIcon = isPdfAttachment(attachment) ? icon.file : icon.link;
    const canOpenOriginal = /^https?:\/\//i.test(String(attachment.url || ''));
    const cardOpenAttrs = canOpenOriginal
      ? ` data-external-url="${escapeHtml(attachment.url)}" role="link" tabindex="0"`
      : '';
    const cardAction = canOpenOriginal
      ? t('点击在浏览器中打开')
      : t('本机附件');
    const unavailableText = canOpenOriginal
      ? t('Melo 还没有从这个链接提取到文字。点击在浏览器中打开。')
      : t('Melo 已收到这个附件，但还没有提取到文字。');

    return ui`
      <div class="message-attachment-card link-card" data-copyable-surface${cardOpenAttrs}>
        <div class="link-card-main">
          <span class="chip-icon">${cardIcon}</span>
          <span>
            <strong>${escapeHtml(title)}</strong>
            <span class="link-card-url">${escapeHtml(attachment.url)}</span>
          </span>
        </div>
        ${renderCopyLinkButton(attachment.url, escapeHtml)}
        ${preview ? ui`
          <div class="link-preview">
            ${imageUrl ? ui`<img class="link-preview-image" src="${escapeHtml(imageUrl)}" alt="" loading="lazy" />` : ''}
            <div class="link-preview-copy">
              ${metaLine ? ui`<div class="link-preview-meta">${escapeHtml(metaLine)}</div>` : ''}
              <div class="link-preview-text">${escapeHtml(truncate(previewText, 360))}</div>
              <div class="link-preview-action">${escapeHtml(cardAction)}</div>
            </div>
          </div>
        ` : ui`
          <div class="link-preview is-empty">
            <div class="link-preview-copy">
              <div class="link-preview-meta">${escapeHtml(previewStatus)}</div>
              <div class="link-preview-text">${escapeHtml(unavailableText)}</div>
            </div>
          </div>
        `}
      </div>
    `;
  };

  const isPlayableVideoUrl = url =>
    /^(data:video\/|https?:\/\/.+\.(?:mp4|mov|webm|m4v|mkv)(?:\?|$)|\/api\/media\/(?:uploads|attachments)\/[0-9a-f-]+\.(?:mp4|mov|webm|m4v|mkv)$)/i.test(String(url || ''));

  const isSocialPreviewUrl = url => {
    try {
      const host = new URL(String(url || '')).hostname.replace(/^www\./, '').toLowerCase();
      return [
        'douyin.com',
        'v.douyin.com',
        'iesdouyin.com',
        'xiaohongshu.com',
        'xhslink.com',
      ].some(suffix => host === suffix || host.endsWith(`.${suffix}`));
    } catch {
      return false;
    }
  };

  return ui`
    <div class="message-attachments">
      ${attachments
        .map(attachment => {
          if (attachment.kind === 'image') {
            const reference = message.id && attachment.id
              ? ` data-image-ref="${escapeHtml(JSON.stringify({ messageId: message.id, attachmentId: attachment.id, ...(message.metadata?.chatId ? { chatId: message.metadata.chatId } : {}) }))}"` : '';
            return ui`
              <figure class="message-attachment-card media-card image-card">
                <button type="button" class="message-image-preview" data-image-preview aria-label="预览图片：${escapeHtml(attachmentLabel(attachment))}" title="点击放大预览">
                  <img src="${escapeHtml(attachment.url)}" alt="${escapeHtml(attachmentLabel(attachment))}" class="message-image"${reference} />
                </button>
                <figcaption>${escapeHtml(attachmentLabel(attachment))}</figcaption>
              </figure>
            `;
          }

          if (attachment.kind === 'video') {
            if (!isPlayableVideoUrl(attachment.url) || isSocialPreviewUrl(attachment.url)) {
              return renderLinkAttachmentCard(attachment);
            }
            const status = describeVideoExtractionStatus(message, attachment);
            const studied = videoExtraction(message, attachment);
            return ui`
              <div class="message-attachment-card media-card">
                <video class="message-video" controls preload="metadata" src="${escapeHtml(attachment.url)}"></video>
                <div class="media-caption">
                  ${escapeHtml(attachmentLabel(attachment))}
                  <span class="media-caption-hint">${escapeHtml(status)}</span>
                  ${studied ? (savedVideoKnowledge[attachment.id] ? ui`<button type="button" class="small-button" disabled>已存入知识</button>` : ui`<button type="button" class="small-button" data-action="save-video-knowledge" data-message-id="${escapeHtml(message.id || '')}" data-attachment-id="${escapeHtml(attachment.id || '')}">存为知识</button>`) : ''}
                </div>
              </div>
            `;
          }

          if (attachment.kind === 'audio') {
            const status = describeAudioExtractionStatus(message, attachment);
            return ui`
              <div class="message-attachment-card audio-card" data-audio-url="${escapeHtml(attachment.url)}">
                <div class="audio-card-title">
                  <span class="chip-icon">${icon.audio}</span>
                  ${escapeHtml(attachmentLabel(attachment))}
                  <span class="media-caption-hint">${escapeHtml(status)}</span>
                </div>
                <audio class="message-audio" controls src="${escapeHtml(attachment.url)}"></audio>
              </div>
            `;
          }

          return renderLinkAttachmentCard(attachment);
        })
        .join('')}
    </div>
  `;
}
import { renderCopyLinkButton } from './linkActions.js';
