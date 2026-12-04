import { useEffect, useState } from 'react';
import { BellRing, Download } from 'lucide-react';
import { showAlert } from '../components/common/dialogs.tsx';
import { useT } from '../i18n/index.ts';
import { chatAuthApi } from '../services/chatApi.ts';
import { usePreferences } from '../services/preferenceStore.ts';

type InstallEvent = Event & { prompt: () => Promise<{ outcome: 'accepted' | 'dismissed' }> };
const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = () => matchMedia('(display-mode: standalone)').matches ||
  Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
let installEvent: InstallEvent | undefined;

export function initChatPwa() {
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installEvent = event as InstallEvent;
    window.dispatchEvent(new Event('hlchat:install'));
  });
  window.addEventListener('appinstalled', () => {
    installEvent = undefined;
    window.dispatchEvent(new Event('hlchat:install'));
  });
  if (import.meta.env.PROD) void navigator.serviceWorker?.register(import.meta.env.BASE_URL + 'sw.js', { scope: import.meta.env.BASE_URL }).catch(() => {});
}

export function ChatPwaActions({ signedIn, compact = false }: { signedIn: boolean; compact?: boolean }) {
  const t = useT();
  const { language } = usePreferences();
  const [prompt, setPrompt] = useState(installEvent);
  const [standalone, setStandalone] = useState(isStandalone);
  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const update = () => { setPrompt(installEvent); setStandalone(isStandalone()); };
    window.addEventListener('hlchat:install', update);
    return () => window.removeEventListener('hlchat:install', update);
  }, []);
  const iosSafari = isIos && /Safari/.test(navigator.userAgent) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(navigator.userAgent);
  const install = async () => {
    if (!prompt) { void showAlert(t('chat.installIos')); return; }
    installEvent = undefined;
    setPrompt(undefined);
    try { await prompt.prompt(); } catch { /* Browser invalidated the prompt. */ }
  };
  const enablePush = async () => {
    setBusy(true);
    try {
      if (await Notification.requestPermission() === 'granted') {
        await chatAuthApi.syncWebPush(language, true);
        setSubscribed(true);
      }
    } catch { void showAlert(t('chat.pushUnavailable')); }
    finally { setBusy(false); }
  };

  const headerButton = compact
    ? 'inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full hover:bg-slate-100 disabled:opacity-60 sm:min-h-10 sm:min-w-10'
    : 'inline-flex min-h-10 min-w-10 items-center justify-center gap-2 rounded-lg px-2 text-sm font-semibold hover:bg-white/10 disabled:opacity-60';
  return <div className="flex items-center gap-1">
    {!standalone && (prompt || iosSafari) && <button type="button" className={headerButton} onClick={() => void install()}
      aria-label={t('chat.install')} title={t('chat.install')}><Download size={18} /><span className={compact ? 'sr-only' : 'hidden lg:inline'}>{t('chat.install')}</span></button>}
    {signedIn && !subscribed && (!isIos || standalone) && typeof PushManager !== 'undefined' && typeof Notification !== 'undefined' &&
      'serviceWorker' in navigator && import.meta.env.PROD && Notification.permission !== 'denied' &&
      <button type="button" className={headerButton} disabled={busy} onClick={() => void enablePush()}
        aria-label={t('chat.enablePush')} title={t('chat.enablePush')}><BellRing size={18} /><span className={compact ? 'sr-only' : 'hidden lg:inline'}>{t('chat.enablePush')}</span></button>}
  </div>;
}
