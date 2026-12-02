import { useEffect, useState } from 'react';
import { useT } from '../../i18n/index.ts';
import { chatAuthApi, chatError, chatSecurityApi, type ChatProfile } from '../../services/chatApi.ts';
import { fmtDateTime } from '../../utils/localeDate.ts';
import { showConfirm } from '../common/dialogs.tsx';
import { chatButton, chatInput, chatPrimary } from './ChatLogin.tsx';

const eventNames = {
  login_success: 'chat.eventLogin', login_failure: 'chat.eventFailure', new_ip: 'chat.eventIp',
  new_device: 'chat.eventDevice', password_changed: 'chat.eventPassword', session_revoked: 'chat.eventRevoke',
  activation_issued: 'chat.eventActivation', passkey_added: 'chat.eventPasskeyAdd', passkey_removed: 'chat.eventPasskeyRemove',
} as const;

export function ChatSecuritySettings({ admin, profile, standalone }: { admin: boolean; profile: ChatProfile; standalone?: boolean }) {
  const t = useT();
  const [failure, setFailure] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof chatSecurityApi.settings>>>();
  const [status, setStatus] = useState<Awaited<ReturnType<typeof chatSecurityApi.status>>>();
  const [keys, setKeys] = useState<Awaited<ReturnType<typeof chatSecurityApi.passkeys>>>([]);
  const [devices, setDevices] = useState<Awaited<ReturnType<typeof chatSecurityApi.devices>>>([]);
  const [logs, setLogs] = useState<Awaited<ReturnType<typeof chatSecurityApi.events>>>();
  const [sessions, setSessions] = useState(profile.sessions);
  const [filters, setFilters] = useState(new URLSearchParams());
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setFailure(undefined);
    setSaved(false);
    try { await action(); }
    catch (error) { setFailure(error); }
    finally { setBusy(false); }
  };
  useEffect(() => {
    let active = true;
    const assign = <T,>(set: (value: T) => void) => (value: T) => { if (active) set(value); };
    void Promise.all([
      chatSecurityApi.devices(admin).then(assign(setDevices)),
      chatSecurityApi.events(admin, new URLSearchParams()).then(assign(setLogs)),
      ...(admin ? [chatSecurityApi.settings().then(assign(setSettings))]
        : [chatSecurityApi.status().then(assign(setStatus)), chatSecurityApi.passkeys().then(assign(setKeys))]),
    ]).catch(assign(setFailure));
    return () => { active = false; };
  }, [admin]);
  const minutesInput = (value: number) =>
    <input name="minutes" className={chatInput} type="number" min={0} max={1440} defaultValue={value} required />;

  return <div className="space-y-4 text-sm">
    {failure != null && <p role="alert" className="text-rose-700">{chatError(t, failure)}</p>}
    {saved && <p role="status" className="text-emerald-700">{t('chat.settingsSaved')}</p>}
    {admin && settings && <form className="grid gap-2" onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      void run(async () => {
        setSettings(await chatSecurityApi.save({
          ip_policy: String(values.get('cidrs')).split(/[\s,]+/).filter(Boolean),
          device_approval: values.get('approval') === 'on', idle_lock_minutes: Number(values.get('minutes')),
        }));
        window.dispatchEvent(new Event('hlchat:lock-settings'));
        setSaved(true);
      });
    }}>
      <label>{t('chat.ipRanges')}<textarea name="cidrs" className={chatInput + ' py-2'} rows={3} defaultValue={settings.ip_policy.join('\n')} /></label>
      <label className="flex min-h-10 items-center gap-2">
        <input name="approval" type="checkbox" defaultChecked={settings.device_approval} />{t('chat.requireDeviceApproval')}
      </label>
      <label>{t('chat.idleMinutes')}{minutesInput(settings.idle_lock_minutes)}</label>
      <button className={chatPrimary} disabled={busy}>{t('common.save')}</button>
    </form>}
    {!admin && <>
      {standalone && status && <form className="grid gap-2" onSubmit={event => {
        event.preventDefault();
        const minutes = Number(new FormData(event.currentTarget).get('minutes'));
        void run(async () => {
          setStatus(await chatSecurityApi.idle(minutes));
          window.dispatchEvent(new Event('hlchat:lock-settings'));
          setSaved(true);
        });
      }}>
        <label>{t('chat.idlePersonal')}{minutesInput(status.personalMinutes)}</label>
        <p className="text-xs text-slate-600">{t('chat.idleEffective', { minutes: status.minutes })}</p>
        <button className={chatPrimary} disabled={busy}>{t('common.save')}</button>
      </form>}
      <section className="space-y-2 border-t border-slate-200 pt-3">
        <h3 className="text-sm font-bold sm:text-base">{t('chat.passkeys')}</h3>
        {keys.map(key => <div key={key.id} className="flex flex-wrap items-center justify-between gap-2">
          <span>{fmtDateTime(key.created_at)}</span>
          <button className={chatButton} disabled={busy} onClick={async () => {
            if (!await showConfirm(t('chat.confirmRemovePasskey'))) return;
            void run(async () => { await chatSecurityApi.removePasskey(key.id); setKeys(await chatSecurityApi.passkeys()); });
          }}>{t('chat.removePasskey')}</button>
        </div>)}
        {window.PublicKeyCredential && <form className="grid gap-2" onSubmit={event => {
          event.preventDefault();
          const form = event.currentTarget;
          const password = String(new FormData(form).get('password') ?? '');
          form.reset();
          void run(async () => { await chatSecurityApi.register(password); setKeys(await chatSecurityApi.passkeys()); });
        }}>
          <label>{t('chat.passkeyPassword')}<input name="password" type="password" autoComplete="current-password" className={chatInput} /></label>
          <button className={chatButton} disabled={busy}>{t('chat.addPasskey')}</button>
        </form>}
      </section>
      <section className="space-y-2 border-t border-slate-200 pt-3">
        <h3 className="text-sm font-bold sm:text-base">{t('chat.sessions')}</h3>
        {sessions.map(session => <div key={session.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 p-2">
          <div className="min-w-0 break-words">
            <p className="font-semibold">{session.device_label || t('chat.unknownDevice')}</p>
            <p className="text-xs text-slate-600">{t('chat.sessionExpiry', { date: fmtDateTime(session.expires_at) })}</p>
          </div>
          {session.current ? <span className="text-xs font-semibold">{t('chat.currentSession')}</span> :
            <button className={chatButton} disabled={busy} onClick={async () => {
              if (await showConfirm(t('chat.confirmRevoke'))) void run(async () => {
                setSessions((await chatAuthApi.patch({ revokeSessionId: session.id })).sessions);
              });
            }}>{t('chat.revokeSession')}</button>}
        </div>)}
      </section>
    </>}
    <section className="space-y-2 border-t border-slate-200 pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-bold sm:text-base">{t('chat.pendingDevices')}</h3>
        <button className={chatButton} disabled={busy}
          onClick={() => void run(async () => setDevices(await chatSecurityApi.devices(admin)))}>{t('chat.refreshDevices')}</button>
      </div>
      {devices.map(device => <div key={device.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 p-2">
        <div className="min-w-0 break-words">
          <p>{device.device_label || t('chat.unknownDevice')}</p>
          <p className="text-xs text-slate-600">{fmtDateTime(device.created_at)}</p>
          {admin && <p className="break-all text-xs">{device.account_name ?? device.account_id}</p>}
        </div>
        <button className={chatButton} disabled={busy} onClick={async () => {
          if (!await showConfirm(t('chat.confirmDevice'))) return;
          void run(async () => { await chatSecurityApi.approve(admin, device.id); setDevices(await chatSecurityApi.devices(admin)); });
        }}>{t('chat.approveDevice')}</button>
      </div>)}
    </section>
    <section className="space-y-2 border-t border-slate-200 pt-3">
      <h3 className="text-sm font-bold sm:text-base">{t(admin ? 'chat.systemAuthLog' : 'chat.authLog')}</h3>
      <form className="grid gap-2 sm:grid-cols-2" onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const params = new URLSearchParams();
        for (const field of ['event', 'account']) {
          const value = String(data.get(field) ?? '').trim();
          if (value) params.set(field, value);
        }
        void run(async () => { setLogs(await chatSecurityApi.events(admin, params)); setFilters(params); });
      }}>
        <select name="event" className={chatInput} aria-label={t('chat.eventFilter')}>
          <option value="">{t('chat.allEvents')}</option>
          {Object.entries(eventNames).map(([event, name]) => <option key={event} value={event}>{t(name)}</option>)}
        </select>
        {admin && <input name="account" className={chatInput} aria-label={t('chat.accountFilter')} placeholder={t('chat.accountFilter')} />}
        <button className={chatButton} disabled={busy}>{t('chat.applyFilters')}</button>
      </form>
      {logs?.events.map(row => <article key={row.id} className="break-words rounded-lg bg-slate-50 p-2 text-xs">
        <p className="font-semibold">{t(eventNames[row.event as keyof typeof eventNames] ?? 'chat.unknownEvent')}</p>
        <p>{fmtDateTime(row.created_at)}{row.ip && ' · ' + row.ip}{row.device_label && ' · ' + row.device_label}</p>
        {admin && row.account_id && <p className="break-all">{row.account_name ?? row.account_id}</p>}
      </article>)}
      {logs?.events.length === 0 && <p className="text-xs text-slate-600">{t('chat.noAuthEvents')}</p>}
      {logs?.next && <button className={chatButton} disabled={busy} onClick={() => {
        const params = new URLSearchParams(filters);
        params.set('before', logs.next!);
        void run(async () => {
          const page = await chatSecurityApi.events(admin, params);
          setLogs({ ...page, events: [...logs.events, ...page.events] });
        });
      }}>{t('chat.moreEvents')}</button>}
    </section>
  </div>;
}
