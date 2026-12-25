import { currentLanguage, t } from './i18n.js';
const STYLES = {
  compact: { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' },
  full: { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false },
  minute: { hour:'2-digit', minute:'2-digit' },
  clock: { hour:'2-digit', minute:'2-digit', second:'2-digit' },
};
export function formatTime(value, { style='compact', locale=currentLanguage(), timeZone, invalid='' } = {}) {
  if (value === null || value === undefined || value === '') return invalid;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return invalid;
  const options = { ...(STYLES[style] || STYLES.compact), ...(timeZone ? { timeZone } : {}) };
  try { return new Intl.DateTimeFormat(locale, options).format(date); }
  catch { return new Intl.DateTimeFormat('en', STYLES[style] || STYLES.compact).format(date); }
}
const STEPS = [['minute', 60], ['hour', 60], ['day', 24]];
/** «3 小时前» from a time stamp (ISO text or milliseconds); `fallback` when there is none. */
export function formatRelative(value, fallback = '', { now = Date.now(), locale = currentLanguage() } = {}) {
  const at = typeof value === 'number' ? value : Date.parse(value ?? '');
  if (!Number.isFinite(at)) return fallback;
  let amount = Math.max(0, now - at) / 1000, unit = '';
  for (const [name, size] of STEPS) {
    if (Math.round(amount) < size) break;
    amount /= size; unit = name;
  }
  return unit ? new Intl.RelativeTimeFormat(locale).format(-Math.round(amount), unit) : t('刚刚', {}, locale);
}
export function formatNumber(value, locale=currentLanguage()) {
  try { return new Intl.NumberFormat(locale).format(value); }
  catch { return new Intl.NumberFormat('en').format(value); }
}

export function formatUsageCost(usage) {
  return typeof usage?.estimatedCost==='number' && Number.isFinite(usage.estimatedCost) && /^[A-Z]{3}$/.test(usage.currency || '') ? `${usage.estimatedCost.toFixed(5)} ${usage.currency}` : t('费用未知');
}
