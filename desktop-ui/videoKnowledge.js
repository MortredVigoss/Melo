// A processed video becomes a reusable knowledge note: what was seen (frame
// time points) and what was said (transcript), so any Agent can study it later.
import { t } from './i18n.js';
const clock = seconds => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

export function videoExtraction(message, attachment) {
  const media = Array.isArray(message?.extractedMedia) ? message.extractedMedia : [];
  return media.find(entry => entry?.attachmentId === attachment?.id && entry?.metadata?.originalKind === 'video') || null;
}

export function videoKnowledgeNote(attachment, entry) {
  const name = attachment?.title || attachment?.fileName || t('视频');
  const meta = entry?.metadata || {};
  const times = Array.isArray(meta.keyframeTimes) ? meta.keyframeTimes : [];
  const transcript = String(entry?.text || '').trim();
  const lines = [`# ${t('视频知识：{name}', { name })}`, ''];
  if (times.length) lines.push(`- ${t('关键画面：{count} 张，时间点 {times}', { count: times.length, times: times.map(clock).join(t('、')) })}`);
  lines.push(`- ${meta.source === 'video-keyframes-only' ? t('文字稿来源：无可识别语音') : t('文字稿来源：视频语音转写')}`, '');
  lines.push(`## ${t('文字稿')}`, '', meta.source === 'video-keyframes-only' || !transcript ? t('（这段视频没有可识别的语音。）') : transcript);
  return { title: t('视频：{name}', { name }).slice(0, 120), content: lines.join('\n'), kind: 'note', language: 'markdown' };
}
