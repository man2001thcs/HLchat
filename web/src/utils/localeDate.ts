import {currentLanguage,LOCALES} from '../i18n/index.ts';
export function fmtDate(value?:string|null){if(!value)return '—';const date=new Date(value);return Number.isNaN(+date)?value:date.toLocaleDateString(LOCALES[currentLanguage()],{timeZone:'Asia/Ho_Chi_Minh'})}
export function fmtDateTime(value?:string|null){if(!value)return '—';const date=new Date(value);return Number.isNaN(+date)?'—':date.toLocaleString(LOCALES[currentLanguage()],{timeZone:'Asia/Ho_Chi_Minh'})}

/** Time-only database values use the same Vietnam timezone and current UI locale. */
export function fmtTime(value?: string | null) {
  if (!value) return '—';
  const date = new Date(/^\d{2}:\d{2}/.test(value) ? `2000-01-01T${value}+07:00` : value);
  return Number.isNaN(+date) ? '—' : date.toLocaleTimeString(LOCALES[currentLanguage()], { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hour12: false });
}

/** Weekday labels share the HR timezone and active locale. */
export function fmtWeekday(value: string) {
  return new Date(value + 'T00:00:00+07:00').toLocaleDateString(LOCALES[currentLanguage()], { weekday: 'short', timeZone: 'Asia/Ho_Chi_Minh' });
}

export function fmtMonth(value: string) {
  return new Date(value + '-01T00:00:00+07:00').toLocaleDateString(LOCALES[currentLanguage()], { month: '2-digit', year: 'numeric', timeZone: 'Asia/Ho_Chi_Minh' });
}
/** Calendar parts for translated administrative date sentences. */
export function calendarDateParts(value: string) {
  const parts = new Intl.DateTimeFormat(LOCALES[currentLanguage()], { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'Asia/Ho_Chi_Minh' }).formatToParts(new Date(value));
  return Object.fromEntries(parts.filter(p => ['day','month','year'].includes(p.type)).map(p => [p.type,p.value]));
}
