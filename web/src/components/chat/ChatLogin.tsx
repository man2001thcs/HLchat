import { AlertCircle, KeyRound, LogIn } from 'lucide-react';
import { ChatTurnstile } from './ChatTurnstile.tsx';
import { useState, type FormEvent } from 'react';
import { useT } from '../../i18n/index.ts';
import { chatAuthApi, chatError, chatSecurityApi } from '../../services/chatApi.ts';
import { beginChatOAuth } from './ChatOAuth.tsx';

export const chatInput = 'min-h-[44px] w-full min-w-0 rounded-xl border border-slate-300 bg-white px-3 text-sm';
export const chatButton = 'min-h-[44px] rounded-lg border border-slate-300 bg-white px-3 text-sm font-semibold';
export const chatPrimary = 'min-h-[44px] rounded-lg bg-blue-600 px-3 text-sm font-semibold text-white';

export function ChatLogin({ oauthFailed }: { oauthFailed?: boolean }) {
  const t = useT();
  const [phone, setPhone] = useState('');
  const erpUsername = /\p{L}/u.test(phone);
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
    if (/\p{L}/u.test(String(values.get('phone') ?? ''))) return;
    void run(() => chatAuthApi.login(activation ? 'activate' : 'phone', { ...Object.fromEntries(values), turnstileToken: captchaToken }));
  };
  const loginErp = () => void run(() => beginChatOAuth(false));
  return <div className="grid min-h-full place-items-center bg-slate-50 p-4">
    <section className="w-full max-w-sm space-y-4 rounded-xl border border-slate-200 bg-white p-5 text-sm shadow-sm sm:p-7">
      <div className="text-center">
        <div className="mx-auto mb-3 size-16 rounded-xl bg-white"><img className="size-full" src={import.meta.env.BASE_URL + 'logo.svg'} alt={t('chat.logoAlt')} /></div>
        <h1 className="text-lg font-bold sm:text-xl">{t('chat.title')}</h1>
        <p className="mt-1 text-slate-600">{t('chat.loginDescription')}</p>
      </div>
      <button type="button" className="chat-chrome-fill flex min-h-11 w-full items-center justify-center gap-2 rounded-xl px-3 py-2 font-semibold text-white disabled:opacity-50"
        disabled={busy} onClick={loginErp}><LogIn size={18} aria-hidden="true" />{t('chat.erpLogin')}</button>
      <div className="flex items-center gap-3 text-xs text-slate-600 before:h-px before:flex-1 before:bg-slate-200 after:h-px after:flex-1 after:bg-slate-200">{t('chat.loginOr')}</div>
      <form className="grid gap-3" onSubmit={submit}>
        <div>
          <label className="grid gap-1">{t('chat.phone')}<input name="phone" className={chatInput} type="tel" autoComplete="tel" required
            value={phone} onChange={event => setPhone(event.target.value)} aria-describedby={erpUsername ? 'erp-username-hint' : undefined} /></label>
          {erpUsername && <p id="erp-username-hint" className="mt-1 text-xs text-slate-600" role="status">
            {t('chat.erpUsernameHint', { login: t('chat.erpLogin') })}
          </p>}
        </div>
        {activation && <label className="grid gap-1">{t('chat.activationCode')}<input name="code" className={chatInput} autoComplete="one-time-code" maxLength={8} required /></label>}
        <label className="grid gap-1">{t(activation ? 'chat.newPassword' : 'chat.password')}<input name="password" className={chatInput}
          type="password" autoComplete={activation ? 'new-password' : 'current-password'} minLength={activation ? 8 : undefined} required /></label>
        {siteKey && <ChatTurnstile key={captchaAttempt} siteKey={siteKey} onToken={setCaptchaToken} />}
        <button className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 font-semibold hover:bg-slate-50 disabled:opacity-50" disabled={busy || erpUsername || Boolean(siteKey && !captchaToken)}>{t(activation ? 'chat.activate' : 'chat.signIn')}</button>
      </form>
      <div className="grid">
        {window.PublicKeyCredential && <button type="button" className="flex min-h-11 items-center justify-center gap-2 rounded-xl font-semibold hover:bg-slate-100" disabled={busy}
          onClick={() => void run(chatSecurityApi.loginPasskey)}><KeyRound size={17} aria-hidden="true" />{t('chat.signInPasskey')}</button>}
        <button type="button" className="min-h-11 rounded-xl text-slate-600 hover:bg-slate-100" disabled={busy} onClick={() => { setActivation(!activation); setFailure(null); }}>
          {t(activation ? 'chat.signIn' : 'chat.activate')}
        </button>
      </div>
      {(failure != null || oauthFailed) && <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-rose-800">
        <AlertCircle size={18} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 [overflow-wrap:anywhere]">{failure != null ? chatError(t, failure) : t('chat.oauthFailed')}</span>
      </div>}
    </section>
  </div>;
}
