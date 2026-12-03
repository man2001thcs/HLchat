// frontend/src/services/preferences.ts
// Cài đặt giao diện theo tài khoản (document/design/cai-dat-ca-nhan.md):
//  - Áp dụng lên <html>: data-theme (light | dark), data-toast (vị trí popup), data-font (cỡ chữ), lớp reduce-motion,
//    biến CSS --app-chrome (màu header / footer / thanh dưới), lang (ngôn ngữ - chuỗi ở i18n/). CSS ở index.css.
//  - Bản nhớ tạm localStorage 'npc.prefs' áp dụng ngay khi mở app (trước khi đăng nhập / tải từ máy chủ - không nháy màu).
//  - Đổi trong Hồ sơ › Cài đặt giao diện: áp dụng ngay, lưu máy chủ sau 0,6 s (PUT /api/me/preferences).
import { useSyncExternalStore } from 'react';

export type ThemePref = 'light' | 'dark' | 'system';
export type ToastPosition = 'top-right' | 'top-center' | 'bottom-right' | 'bottom-center';
export type Language = 'vi' | 'en' | 'zh';
export type StartTab = 'auto' | 'rnd' | 'bin-management' | 'products' | 'incidents' | 'qc' | 'production-plan' | 'chat';

export interface UserPreferences {
  subtabs: Record<string, { order: string[]; hidden: string[] }>;
  headerPosition: 'top' | 'left' | 'right';
  headerPinned: boolean;
  theme: ThemePref;
  chromeColor: string;
  toastPosition: ToastPosition;
  toastSeconds: 3 | 5 | 8;
  sound: boolean;
  chatErpNotifications: boolean;
  pushPrompt: boolean; // Tự hỏi bật push sau đăng nhập
  fontScale: 'sm' | 'md' | 'lg';
  startTab: StartTab;
  reduceMotion: 'system' | 'on' | 'off';
  language: Language; // document/design/da-ngon-ngu.md
}

export const DEFAULT_PREFERENCES: UserPreferences = {
  subtabs: {},
  headerPosition: 'top',
  headerPinned: false,
  theme: 'light',
  chromeColor: '#0f172a',
  toastPosition: 'top-right',
  toastSeconds: 3,
  sound: false,
  chatErpNotifications: true,
  pushPrompt: true,
  fontScale: 'md',
  startTab: 'auto',
  reduceMotion: 'system',
  language: 'vi',
};

/** Màu khung có sẵn (tên hiển thị: i18n prefs.presets.<key>) */
export const CHROME_PRESETS = [
  { key: 'default', color: '#0f172a' },
  { key: 'navy', color: '#0b2a4a' },
  { key: 'green', color: '#064e3b' },
  { key: 'purple', color: '#3b0764' },
  { key: 'maroon', color: '#4c0519' },
  { key: 'charcoal', color: '#27272a' },
] as const;

const CACHE_KEY = 'npc.prefs';
const listeners = new Set<() => void>();
let current: UserPreferences = readCache();
let systemDark: MediaQueryList | null = null;
let systemMotion: MediaQueryList | null = null;

/** Bản nhớ cũ hoặc giá trị lạ luôn trở về bố cục mặc định. */
export function normalizePreferences(raw: Partial<UserPreferences>): UserPreferences {
  return { ...DEFAULT_PREFERENCES, ...raw,
    headerPosition: ['top', 'left', 'right'].includes(raw?.headerPosition as string) ? raw.headerPosition! : 'top',
    reduceMotion: raw.reduceMotion === 'on' || raw.reduceMotion === 'off' ? raw.reduceMotion : 'system',
    headerPinned: typeof raw?.headerPinned === 'boolean' ? raw.headerPinned : false,
    subtabs: raw?.subtabs && typeof raw.subtabs === 'object' && !Array.isArray(raw.subtabs) ? raw.subtabs : {},
  };
}

function readCache(): UserPreferences {
  try {
    return normalizePreferences(JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'));
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

function writeCache(p: UserPreferences) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(p));
  } catch {
    /* bỏ qua (trình duyệt chặn lưu trữ) */
  }
}

/** Giữ màu khung đủ tối để chữ trắng trên header / footer luôn đọc được (độ sáng HSL <= 32%) */
export function clampChromeColor(hex: string): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return DEFAULT_PREFERENCES.chromeColor;
  const n = parseInt(m[1], 16);
  let r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (l <= 0.32) return hex.toLowerCase();
  const k = 0.32 / l; // thu nhỏ đều 3 kênh: giữ sắc màu, giảm độ sáng
  r *= k; g *= k; b *= k;
  const to = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}`;
}

export function resolvedTheme(p: UserPreferences = current): 'light' | 'dark' {
  if (p.theme === 'system') return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  return p.theme;
}

/** Giảm hiệu ứng: theo cài đặt, "theo hệ thống" thì theo prefers-reduced-motion */
export function prefersReducedMotion(): boolean {
  if (current.reduceMotion === 'on') return true;
  if (current.reduceMotion === 'off') return false;
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

function subscribeMotion(listener: () => void) {
  window.addEventListener('hlchat:motion-change', listener);
  return () => window.removeEventListener('hlchat:motion-change', listener);
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribeMotion, prefersReducedMotion);
}

function apply(p: UserPreferences) {
  const html = document.documentElement;
  const theme = resolvedTheme(p);
  html.dataset.headerPosition = p.headerPosition;
  html.dataset.headerPinned = String(p.headerPinned);
  html.dataset.theme = theme;
  html.style.colorScheme = theme;
  html.dataset.toast = p.toastPosition;
  html.dataset.font = p.fontScale;
  html.lang = p.language === 'zh' ? 'zh-CN' : p.language;
  const reduced = prefersReducedMotion();
  const motionChanged = html.classList.contains('reduce-motion') !== reduced;
  html.classList.toggle('reduce-motion', reduced);
  if (motionChanged) window.dispatchEvent(new Event('hlchat:motion-change'));
  html.style.setProperty('--app-chrome', clampChromeColor(p.chromeColor));
  const themeColor = document.querySelector('meta[name="theme-color"]');
  themeColor?.setAttribute('content', themeColor.hasAttribute('data-chat-theme') && theme === 'light' ? '#f8fafc' : clampChromeColor(p.chromeColor));
}

/** Gọi 1 lần khi khởi động (main.tsx): áp dụng bản nhớ tạm + theo dõi đổi sáng / tối của hệ thống */
export function initPreferences() {
  apply(current);
  if (!systemDark && window.matchMedia) {
    systemDark = window.matchMedia('(prefers-color-scheme: dark)');
    systemMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const re = () => apply(current);
    systemDark.addEventListener?.('change', re);
    systemMotion.addEventListener?.('change', re);
    window.addEventListener('storage', event => {
      if (event.key === CACHE_KEY || event.key === null) reloadLocalPreferences();
    });
  }
}

export function setPreferences(p: UserPreferences) {
  current = p;
  apply(p);
  writeCache(p);
  listeners.forEach((l) => l());
}

export function getPreferences(): UserPreferences {
  return current;
}

export function usePreferences(): UserPreferences {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current
  );
}

export function reloadLocalPreferences() {
  current = readCache();
  apply(current);
  listeners.forEach(listener => listener());
}

export function setLocalPreferences(patch: Partial<UserPreferences>) {
  setPreferences({ ...readCache(), ...patch });
}

/** Tiếng "ting" ngắn khi có thông báo mới (nếu bật âm báo) */
let audioCtx: AudioContext | null = null;
export function playNotifySound(force = false) {
  if (!force && !current.sound) return;
  try {
    audioCtx = audioCtx || new AudioContext();
    const t = audioCtx.currentTime + 0.01;
    [
      [1046, 0],
      [1568, 0.09],
    ].forEach(([f, d]) => {
      const o = audioCtx!.createOscillator();
      const g = audioCtx!.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + d);
      g.gain.exponentialRampToValueAtTime(0.18, t + d + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.22);
      o.connect(g).connect(audioCtx!.destination);
      o.start(t + d);
      o.stop(t + d + 0.25);
    });
  } catch {
    /* trình duyệt chặn âm thanh */
  }
}

