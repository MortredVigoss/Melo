import { normalizeLocale } from '../../../shared/agent/locale.js';
const systemLocale = normalizeLocale(typeof navigator !== 'undefined' ? navigator.language : Intl.DateTimeFormat().resolvedOptions().locale);
const interfaceDefault = ['zh','en','ja','ko','es'].includes(systemLocale) ? (systemLocale === 'zh' ? 'zh-CN' : systemLocale) : 'en';
// Device-local preferences. Deliberately excluded from portable workspace sync.
export const LOCAL_PREFERENCE_DEFAULTS = Object.freeze({
  interfaceLanguage: interfaceDefault, textSize: 'standard', motion: 'system', autoCollapse: true,
  sendShortcut: 'enter', voiceLanguage: 'system', restoreSession: false,
  // One switch for the whole app (user decision 2026-12-26; it used to be one per Agent, off by default).
  // macOS still asks for its own permission the first time a location is read.
  location: true,
  // Messages the user may want to send next, below a finished answer (shared/agent/choices.js).
  suggestNext: true,
});
const choices = {
  interfaceLanguage: ['zh-CN', 'en', 'ko', 'ja', 'es'],
  textSize: ['small', 'standard', 'large', 'larger'],
  motion: ['system', 'reduced'], sendShortcut: ['enter', 'command-enter'],
  voiceLanguage: ['zh-CN', 'en-US', 'system'],
};
export function normalizeLocalPreferences(raw = {}) {
  return Object.fromEntries(Object.entries(LOCAL_PREFERENCE_DEFAULTS).map(([key, fallback]) => [key,
    choices[key] ? (choices[key].includes(raw?.[key]) ? raw[key] : fallback)
      : typeof raw?.[key] === 'boolean' ? raw[key] : fallback,
  ]));
}
export function validateLocalPreferencePatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('设置格式无效。');
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(LOCAL_PREFERENCE_DEFAULTS, key) || (choices[key] ? !choices[key].includes(value) : typeof value !== 'boolean')) throw new Error('设置值无效，请刷新后重试。');
  }
  return { ...raw };
}
