import { dismissDialogs } from '../components/common/dialogs.tsx';
import { useEffect, useLayoutEffect, useState } from 'react';
import { chatAuthApi, chatCurrentSessionId, chatError, chatSecurityApi, type ChatLockStatus } from '../services/chatApi.ts';
import { useT } from '../i18n/index.ts';
import { chatButton, chatInput, chatPrimary } from '../components/chat/ChatLogin.tsx';

export function useChatScreenLock(account: string | undefined, enabled: boolean) {
  const sid = enabled && account ? chatCurrentSessionId() : undefined;
  const [state, setState] = useState<{ sid: string; status?: ChatLockStatus; error?: unknown }>();
  const key = sid ? 'hlchat-locked:' + sid : '';
  const activityKey = sid ? 'hlchat-activity:' + sid : '';
  const status = state?.sid === sid ? state?.status : undefined;
  const setStatus = (value: ChatLockStatus) => { if (sid) setState({ sid, status: value }); };
  useEffect(() => {
    if (!sid) return;
    let active = true;
    let lastActivity = Number(localStorage.getItem(activityKey)) || Date.now();
    let lastWrite = 0;
    let latest: ChatLockStatus | undefined;
    let locking = false;
    let confirming = Boolean(localStorage.getItem(key));
    const update = (value: ChatLockStatus) => {
      latest = value;
      if (active) setState({ sid, status: value });
    };
    const record = () => {
      if (latest?.locked || locking) return;
      if (deadlinePassed()) { lock(); return; }
      const now = Date.now();
      if (now - lastWrite > 1000) {
        localStorage.setItem(activityKey, String(now));
        lastWrite = now;
      }
      lastActivity = now;
    };
    const sync = async () => {
      try {
        const value = await chatSecurityApi.status();
        if (!active || locking) return;
        if (!value.locked && confirming && localStorage.getItem(key)) {
          update({ ...value, locked: true });
          await persistLock();
          return;
        }
        update(value);
      } catch (error) {
        if (active) setState(previous => ({ sid, status: previous?.sid === sid ? previous.status : undefined, error }));
      }
    };
    const persistLock = async () => {
      if (!latest || locking || !active) return;
      locking = true;
      try {
        await chatSecurityApi.lock();
        confirming = false;
      } catch (error) {
        if (active) setState({ sid, status: latest, error });
      } finally { locking = false; }
    };
    const lock = () => {
      if (!latest || latest.locked || locking || !active) return;
      confirming = true;
      update({ ...latest, locked: true });
      localStorage.setItem(key, '1');
      void persistLock();
    };
    const deadlinePassed = () => Boolean(latest?.minutes &&
      Date.now() - Math.max(lastActivity, Number(localStorage.getItem(activityKey))) >= latest.minutes * 60_000);
    const check = () => { if (deadlinePassed()) lock(); };
    const crossTab = (event: StorageEvent) => {
      if (event.key !== key) return;
      confirming = Boolean(event.newValue);
      if (event.newValue && latest) update({ ...latest, locked: true });
      else void sync();
    };
    const serverLocked = () => {
      if (latest) update({ ...latest, locked: true });
      void sync();
    };
    const events = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'];
    for (const event of events) window.addEventListener(event, record, { passive: true });
    window.addEventListener('storage', crossTab);
    window.addEventListener('hlchat:locked', serverLocked);
    window.addEventListener('hlchat:lock-settings', sync);
    document.addEventListener('visibilitychange', check);
    if (!localStorage.getItem(activityKey)) localStorage.setItem(activityKey, String(lastActivity));
    void sync().then(check);
    const timer = window.setInterval(check, 1000);
    const poll = window.setInterval(sync, 30_000);
    return () => {
      active = false;
      for (const event of events) window.removeEventListener(event, record);
      window.removeEventListener('storage', crossTab);
      window.removeEventListener('hlchat:locked', serverLocked);
      window.removeEventListener('hlchat:lock-settings', sync);
      document.removeEventListener('visibilitychange', check);
      window.clearInterval(timer);
      window.clearInterval(poll);
    };
  }, [sid, key, activityKey]);
  const unlock = async (password?: string) => {
    if (!(await chatSecurityApi.status()).locked) await chatSecurityApi.lock();
    if (password === undefined) await chatSecurityApi.unlockPasskey();
    else await chatSecurityApi.unlock(password);
    localStorage.setItem(activityKey, String(Date.now()));
    localStorage.removeItem(key);
    setStatus(await chatSecurityApi.status());
    window.dispatchEvent(new Event('hlchat:lock-settings'));
  };
  return { status, pending: Boolean(sid && !status), error: state?.sid === sid ? state?.error : undefined, unlock };
}

export function ChatScreenLock({ status, unlock }: { status: ChatLockStatus; unlock: (password?: string) => Promise<void> }) {
  const t = useT();
  useLayoutEffect(dismissDialogs, []);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setFailure(undefined);
    try { await action(); }
    catch (error) { setFailure(error); }
    finally { setBusy(false); }
  };
  return <main data-chat-screen-locked className="grid h-dvh place-items-center overflow-auto bg-slate-50 p-4 text-sm">
    <section className="w-full max-w-sm space-y-3 rounded-xl border border-slate-200 bg-white p-4">
      <h1 className="text-lg font-bold sm:text-xl">{t('chat.screenLocked')}</h1>
      {status.hasPassword && <form className="grid gap-2" onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        const password = String(new FormData(form).get('password') ?? '');
        form.reset();
        void run(() => unlock(password));
      }}>
        <label>{t('chat.password')}<input className={chatInput} name="password" type="password" autoComplete="current-password" required /></label>
        <button className={chatPrimary} disabled={busy}>{t('chat.unlockScreen')}</button>
      </form>}
      {!status.hasPassword && !status.hasPasskey && <p>{t('chat.lockSignInAgain')}</p>}
      <div className="flex flex-wrap gap-2">
        {status.hasPasskey && <button className={chatButton} disabled={busy} onClick={() => void run(() => unlock())}>{t('chat.unlockPasskey')}</button>}
        <button className={chatButton} disabled={busy} onClick={() => void run(chatAuthApi.logout)}>{t('chat.signOut')}</button>
      </div>
      {failure != null && <p role="alert" className="text-rose-700">{chatError(t, failure)}</p>}
    </section>
  </main>;
}
