import { AlertCircle, KeyRound, LogIn, MessagesSquare, ShieldCheck, Video } from 'lucide-react';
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
  const logo = <img className="size-full" src={import.meta.env.BASE_URL + 'logo.svg'} alt={t('chat.logoAlt')} />;
  const features = [
    [MessagesSquare, 'chat.loginFeatureChat'],
    [Video, 'chat.loginFeatureCall'],
    [ShieldCheck, 'chat.loginFeatureSecure'],
  ] as const;
  return <div className="relative isolate grid min-h-full place-items-center overflow-hidden bg-slate-50 p-4 sm:p-8">
    <div aria-hidden="true" className="pointer-events-none absolute -left-24 -top-24 -z-10 size-80 rounded-full chat-chrome-fill opacity-15 blur-3xl" />
    <div aria-hidden="true" className="pointer-events-none absolute -bottom-32 -right-24 -z-10 size-96 rounded-full bg-blue-400 opacity-15 blur-3xl" />
    <div className="grid w-full max-w-sm overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl md:max-w-4xl md:grid-cols-[1fr_1.1fr]">
    <aside className="relative hidden flex-col justify-between gap-8 overflow-hidden chat-chrome-fill p-8 text-white md:flex lg:p-10">
      <div aria-hidden="true" className="pointer-events-none absolute -right-16 -top-16 size-56 rounded-full bg-white opacity-10" />
      <div aria-hidden="true" className="pointer-events-none absolute -bottom-20 -left-10 size-64 rounded-full bg-white opacity-5" />
      <div className="relative space-y-4">
        <div className="size-16 rounded-2xl bg-white p-1.5 shadow-lg">{logo}</div>
        <div>
          <h1 className="text-2xl font-bold lg:text-3xl">{t('chat.title')}</h1>
          <p className="mt-2 text-sm text-white/85 lg:text-base">{t('chat.loginDescription')}</p>
        </div>
      </div>
      <ul className="relative space-y-3 text-sm">
        {features.map(([Icon, key]) => <li key={key} className="flex items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-white/15"><Icon size={18} aria-hidden="true" /></span>
          <span className="min-w-0">{t(key)}</span>
        </li>)}
      </ul>
    </aside>
    <section className="w-full min-w-0 space-y-4 p-5 text-sm sm:p-8">
      <div className="text-center md:hidden">
        <div className="mx-auto mb-3 size-16 rounded-2xl bg-white p-1 shadow-md">{logo}</div>
        <h1 className="text-lg font-bold sm:text-xl">{t('chat.title')}</h1>
        <p className="mt-1 text-slate-600">{t('chat.loginDescription')}</p>
      </div>
      <h2 className="hidden text-xl font-bold md:block">{t('chat.signIn')}</h2>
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
    </div>
  </div>;
}
