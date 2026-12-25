// How a schedule reads, on the page and on the card that asks for it.
import { formatTime } from '../../format.js';
import { currentLanguage, t } from '../../i18n.js';

const HOUR = 60, DAY = 24 * HOUR;
// 1 January 2024 was a Monday, the first day of the stored week.
const dayName = day => new Intl.DateTimeFormat(currentLanguage(), { weekday: 'short', timeZone: 'UTC' }).format(Date.UTC(2024, 0, day));

export const momentText = (value, { timeZone } = {}) => formatTime(value, { timeZone });

export function whenText(schedule) {
  switch (schedule.kind) {
    case 'once': return t('只运行一次，{time}', { time: momentText(schedule.at, schedule) });
    case 'daily': return t('每天 {time}', { time: schedule.time });
    case 'weekly': return t('每周 {days} {time}', { days: schedule.days.map(dayName).join(t('、')), time: schedule.time });
    default: return schedule.minutes % DAY === 0 ? t('每 {count} 天', { count: schedule.minutes / DAY })
      : schedule.minutes % HOUR === 0 ? t('每 {count} 小时', { count: schedule.minutes / HOUR })
      : t('每 {count} 分钟', { count: schedule.minutes });
  }
}
