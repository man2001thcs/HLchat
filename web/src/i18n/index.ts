// frontend/src/i18n/index.ts
// Đa ngôn ngữ (document/design/da-ngon-ngu.md): Tiếng Việt (gốc) / English / 中文 theo Cài đặt cá nhân (preferences.language).
//  - Trong component: const t = useT();  t('nav.tabQc')  ·  t('bell.unread', { n: 3 })  – vẽ lại khi đổi ngôn ngữ
//  - Ngoài React: t('dialog.ok')  (đọc ngôn ngữ hiện tại)
//  - Chuỗi có thẻ (đậm, icon): rich(t('x'), { b: <strong>…</strong> }) thay {b} bằng node
// Từ điển en / zh phải đủ khóa như vi.ts (TypeScript báo lỗi khi thiếu) – chuỗi giao diện mới thêm vào cả 3 file.
import React, { useCallback } from 'react';
import { getPreferences, Language, usePreferences } from '../services/preferenceStore.ts';
import { vi } from './vi.ts';
import { en } from './en.ts';
import { zh } from './zh.ts';

type Leaves<T, P extends string = ''> = {
  [K in keyof T & string]: T[K] extends string ? `${P}${K}` : Leaves<T[K], `${P}${K}.`>;
}[keyof T & string];

/** Khóa chuỗi hợp lệ (vd 'nav.tabQc') */
export type TKey = Leaves<typeof vi>;
export type TParams = Record<string, string | number | null | undefined>;
export type TFn = (key: TKey, params?: TParams) => string;

const DICTS: Record<Language, unknown> = { vi, en, zh };

export const LANGUAGES: { id: Language; label: string; short: string }[] = [
  { id: 'vi', label: 'Tiếng Việt', short: 'VI' },
  { id: 'en', label: 'English', short: 'EN' },
  { id: 'zh', label: '中文', short: '中' },
];

/** Định dạng ngày giờ theo ngôn ngữ */
export const LOCALES: Record<Language, string> = { vi: 'vi-VN', en: 'en-GB', zh: 'zh-CN' };

function lookup(dict: unknown, key: string): string | undefined {
  let cur: any = dict;
  for (const part of key.split('.')) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return typeof cur === 'string' ? cur : undefined;
}

export function translate(lang: Language, key: TKey, params?: TParams): string {
  // Khóa không có (vd dữ liệu cũ) -> bản tiếng Việt -> chính khóa
  const raw = lookup(DICTS[lang] ?? vi, key) ?? lookup(vi, key) ?? key;
  return params ? raw.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k] ?? '') : m)) : raw;
}

/** Ngoài React: theo ngôn ngữ hiện tại */
export const t: TFn = (key, params) => translate(getPreferences().language, key, params);

export function currentLanguage(): Language {
  return getPreferences().language;
}

/** Trong component: hàm t theo ngôn ngữ, component vẽ lại khi đổi ngôn ngữ */
export function useT(): TFn {
  const { language } = usePreferences();
  return useCallback<TFn>((key, params) => translate(language, key, params), [language]);
}

export function useLanguage(): Language {
  return usePreferences().language;
}

/** Thay {ten} trong chuỗi đã dịch bằng React node (chữ đậm, icon, liên kết) */
export function rich(text: string, nodes: Record<string, React.ReactNode>): React.ReactNode {
  return text.split(/(\{\w+\})/g).map((part, i) => {
    const m = /^\{(\w+)\}$/.exec(part);
    return React.createElement(React.Fragment, { key: i }, m && m[1] in nodes ? nodes[m[1]] : part);
  });
}

/** "x phút trước" theo ngôn ngữ (Intl.RelativeTimeFormat); quá 7 ngày -> ngày */
export function timeAgo(iso: string, lang: Language = currentLanguage()): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return translate(lang, 'common.justNow');
  const rtf = new Intl.RelativeTimeFormat(LOCALES[lang], { numeric: 'auto' });
  if (s < 3600) return rtf.format(-Math.floor(s / 60), 'minute');
  if (s < 86400) return rtf.format(-Math.floor(s / 3600), 'hour');
  if (s < 7 * 86400) return rtf.format(-Math.floor(s / 86400), 'day');
  return new Date(iso).toLocaleDateString(LOCALES[lang]);
}
