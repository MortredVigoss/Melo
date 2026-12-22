import { maskQuotations } from './quotedText.js';

export const REPLY_LOCALES = Object.freeze(['zh','en','ja','ko','es','ar','ru']);
export function normalizeLocale(value, fallback = 'en') {
  const base = String(value || '').replace('_', '-').split('-')[0].toLowerCase();
  return REPLY_LOCALES.includes(base) ? base : fallback;
}
export function detectReplyLanguage(text = '') {
  const original = String(text).replace(/```[\s\S]*?```|https?:\/\/\S+|@\w+/g, ' ').trim();
  const instruction = maskQuotations(original);
  const value = /\p{L}/u.test(instruction) ? instruction : original;
  const count = pattern => (value.match(pattern) || []).length;
  // Prefer the dominant script of the instruction. A borrowed word or
  // accented name alone cannot establish the surrounding language.
  const kana = count(/[\u3040-\u30ff]/gu), hangul = count(/[\uac00-\ud7af\u1100-\u11ff]/gu), han = count(/[\u3400-\u9fff]/gu);
  const chineseOnly = /[这这么吗们没还给谁哪啊呢您你她它很什怎這麼嗎們沒還給誰]/u.test(value);
  if (kana && !chineseOnly && kana * 5 >= kana + han) return 'ja';
  if (hangul && !chineseOnly) return 'ko';
  if (han || kana || hangul) return 'zh';
  if (/[\u0600-\u06ff]/u.test(value)) return 'ar';
  if (/[\u0400-\u04ff]/u.test(value)) return 'ru';
  // Determine the language of the surrounding instruction before looking
  // at accented words or a noun phrase that may be its quoted subject.
  if (/[¿¡]|\b(?:hola|gracias|quiero|puedes|cómo|ayuda|necesito|dime|cambia|dónde|cuánto|por favor)\b/iu.test(value)) return 'es';
  if (/\b(?:the|please|hello|thanks|what|how|can|could|would|is|are|help|show|explain|translate|tell|about|does|did|when|where|why|who|which|find|give|make|write|and|of|for|with|you|your|this|that)\b/iu.test(value)) return 'en';
  if (/[ñáéíóú]/iu.test(value) || /\p{L}\s+(?:el|la|los|las|un|una|unos|unas|del|para)\s+\p{L}/u.test(value)) return 'es';
  if ((value.match(/[A-Za-z]+/g) || []).length >= 2 && /[A-Za-z]/.test(value)) return 'en';
  return null;
}
export function resolveReplyLocale({ agentLanguage, text = '', channelLanguage, interfaceLanguage, systemLanguage = 'en' } = {}) {
  return normalizeLocale(agentLanguage, '') || detectReplyLanguage(text) || normalizeLocale(channelLanguage, '') || normalizeLocale(interfaceLanguage, '') || normalizeLocale(systemLanguage);
}
export function localeOperation(input) {
  return replyLocale(input.chat, input.text, input);
}

// Conversation language is request-local. An attachment-only turn inherits the
// most recent user language; assistant prose never overrides the user's choice.
export function replyLocale(chat = {}, userMessage = '', preferences = {}) {
  const fixed = normalizeLocale(preferences.agentLanguage || chat.replyLanguage, '');
  // `readLanguage`: the interpretation of the message named it. This module also runs in the browser and reads nothing itself.
  if (!fixed && preferences.readLanguage) return preferences.readLanguage;
  const text = [userMessage, ...(chat.messages || []).filter(row => row.role === 'user').reverse().map(row => typeof row.content === 'string' ? row.content : '')]
    .find(value => detectReplyLanguage(value)) || '';
  return resolveReplyLocale({ ...preferences, agentLanguage: preferences.agentLanguage || chat.replyLanguage, text });
}

// Words of four letters or more in any alphabet; scripts written without spaces (kana, Han, Hangul, Thai) as
// overlapping pairs. ASCII letters alone left an answer in Russian, Greek or Arabic without a single anchor,
// and cut a Spanish word at its first accent.
const EXCERPT_TOKEN = /\d+(?:[.,:]\d+)*|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f]{2,}|(?:(?![\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f])[\p{L}\p{M}])(?:(?![\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f])[\p{L}\p{M}'’-]){3,}/gu;
const EXCERPT_CJK = /^[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f]/u;
export function visitEvidenceTokens(value, visit) {
  for (const match of String(value).matchAll(EXCERPT_TOKEN)) {
    const token = match[0];
    if (!EXCERPT_CJK.test(token)) { if (visit(token.toLowerCase(), match.index) === false) return; continue; }
    for (let i = 0; i + 2 <= token.length; i++) if (visit(token.slice(i, i + 2), match.index + i) === false) return;
  }
}
