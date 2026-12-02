import { useEffect, useRef } from 'react';
import { useT } from '../../i18n/index.ts';

type Widget = {
  render(node: HTMLElement, options: {
    sitekey: string; action: string; size: 'flexible'; callback(token: string): void;
    'expired-callback'(): void; 'error-callback'(): void;
  }): string;
  remove(id: string): void;
};
let loading: Promise<Widget> | undefined;
function loadWidget() {
  const browser = window as Window & { turnstile?: Widget };
  if (browser.turnstile) return Promise.resolve(browser.turnstile);
  loading ??= new Promise<Widget>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = () => browser.turnstile ? resolve(browser.turnstile) : reject();
    script.onerror = () => { script.remove(); reject(); };
    document.head.append(script);
  }).catch(error => { loading = undefined; throw error; });
  return loading;
}

export function ChatTurnstile({ siteKey, onToken }: { siteKey: string; onToken: (token: string) => void }) {
  const t = useT();
  const node = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let widgetId: string | undefined;
    let widget: Widget | undefined;
    let active = true;
    void loadWidget().then(api => {
      if (!node.current || !active) return;
      widget = api;
      widgetId = api.render(node.current, {
        sitekey: siteKey, action: 'chat_auth', size: 'flexible', callback: onToken,
        'expired-callback': () => onToken(''), 'error-callback': () => onToken(''),
      });
    }).catch(() => { if (active) onToken(''); });
    return () => {
      active = false;
      if (widgetId) widget?.remove(widgetId);
    };
  }, [siteKey, onToken]);
  return <div ref={node} className="min-w-0" aria-label={t('chat.captchaRequired')} />;
}
