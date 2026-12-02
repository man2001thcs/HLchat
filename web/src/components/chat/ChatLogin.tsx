import { ChatTurnstile } from './ChatTurnstile.tsx';
import { useState, type FormEvent } from 'react';
import { useT } from '../../i18n/index.ts';
import { chatAuthApi, chatError, chatSecurityApi } from '../../services/chatApi.ts';
import { beginChatOAuth } from './ChatOAuth.tsx';

export const chatInput = 'min-h-10 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 text-sm';
export const chatButton = 'min-h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm font-semibold';
export const chatPrimary = 'min-h-10 rounded-lg bg-blue-600 px-3 text-sm font-semibold text-white';

export function ChatLogin({ oauthFailed }: { oauthFailed?: boolean }) {
  const t = useT();
  const [activation, setActivation] = useState(false);
  const [siteKey, setSiteKey] = useState('');
  const [captchaToken, setCaptchaToken] = useState('');
  const [captchaAttempt, setCaptchaAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setFailure(null);
    try { await action(); }
    catch (error) {
      if (error instanceof Error && error.message === 'CHAT_CAPTCHA_REQUIRED' && 'siteKey' in error && typeof error.siteKey === 'string') {
        setSiteKey(error.siteKey);
      }
      setCaptchaToken('');
      setCaptchaAttempt(value => value + 1);
      setFailure(error);
    }
    finally { setBusy(false); }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    void run(() => chatAuthApi.login(activation ? 'activate' : 'phone', { ...Object.fromEntries(values), turnstileToken: captchaToken }));
  };
  return <section className="mx-auto w-full max-w-md space-y-4 p-4 text-sm">
    <h1 className="text-lg font-bold sm:text-xl">{t(activation ? 'chat.activate' : 'chat.signIn')}</h1>
    <form className="grid gap-3" onSubmit={submit}>
      <label>{t('chat.phone')}<input name="phone" className={chatInput} type="tel" autoComplete="tel" required /></label>
      {activation && <label>{t('chat.activationCode')}<input name="code" className={chatInput} autoComplete="one-time-code" maxLength={8} required /></label>}
      <label>{t(activation ? 'chat.newPassword' : 'chat.password')}<input name="password" className={chatInput}
        type="password" autoComplete={activation ? 'new-password' : 'current-password'} minLength={activation ? 8 : undefined} required /></label>
      {siteKey && <ChatTurnstile key={captchaAttempt} siteKey={siteKey} onToken={setCaptchaToken} />}
      <button className={chatPrimary} disabled={busy || Boolean(siteKey && !captchaToken)}>{t(activation ? 'chat.activate' : 'chat.signIn')}</button>
    </form>
    <div className="flex flex-wrap gap-2">
      <button type="button" className={chatButton} disabled={busy} onClick={() => { setActivation(!activation); setFailure(null); }}>
        {t(activation ? 'chat.signIn' : 'chat.activate')}
      </button>
      {window.PublicKeyCredential && <button type="button" className={chatButton} disabled={busy}
        onClick={() => void run(chatSecurityApi.loginPasskey)}>{t('chat.signInPasskey')}</button>}
      <button type="button" className={chatButton} disabled={busy} onClick={() => void run(() => beginChatOAuth(false))}>{t('chat.erpLogin')}</button>
    </div>
    {failure == null && oauthFailed && <p role="status" className="text-slate-600">{t('chat.oauthFailed')}</p>}
    {failure != null && <p role="alert" className="text-rose-700">{chatError(t, failure)}</p>}
  </section>;
}
