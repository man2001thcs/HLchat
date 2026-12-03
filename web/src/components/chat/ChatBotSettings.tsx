import { useEffect, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatBotApi, chatError, type ChatBot } from '../../services/chatApi.ts';
import { BottomSheet } from '../common/BottomSheet.tsx';
import { showConfirm } from '../common/dialogs.tsx';
import { ChatAvatar } from './ChatAvatar.tsx';
import { chatButton, chatInput, chatPrimary } from './ChatLogin.tsx';

export function ChatBotSettings() {
  const t = useT();
  const [bots, setBots] = useState<ChatBot[]>([]);
  const [menu, setMenu] = useState<ChatBot>();
  const [credential, setCredential] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    void chatBotApi.admin().then(rows => { if (active) setBots(rows); })
      .catch(error => { if (active) setFailure(error); });
    return () => { active = false; };
  }, []);

  async function manage(action: () => Promise<unknown>) {
    setBusy(true);
    setFailure(null);
    setCredential(undefined);
    setCopied(false);
    try { await action(); setBots(await chatBotApi.admin()); }
    catch (error) { setFailure(error); }
    finally { setBusy(false); }
  }

  function createSystemBot(ai: boolean) {
    const name = t(ai ? 'chat.aiBotName' : 'chat.erpBotName');
    void manage(async () => {
      const result = await chatBotApi.create({
        display_name: name, username: ai ? 'npc_ai_bot' : 'npc_erp_bot', trusted_erp: true, can_initiate: !ai,
      });
      setCredential(result.token);
    });
  }

  return <section className="min-w-0 space-y-3 text-sm">
    <h3 className="text-sm font-bold sm:text-base">{t('chat.createBot')}</h3>
    <div className="flex flex-wrap gap-2">
      {([false, true] as const).map(ai => <button key={String(ai)} type="button" className={chatButton}
        disabled={busy || bots.some(bot => bot.username === (ai ? 'npc_ai_bot' : 'npc_erp_bot'))}
        onClick={() => createSystemBot(ai)}>
        {t(ai ? 'chat.createAiBot' : 'chat.createErpBot')}
      </button>)}
    </div>
    <form className="grid grid-cols-1 gap-2 sm:grid-cols-2" onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const fields = new FormData(form);
      void manage(async () => {
        const result = await chatBotApi.create({ display_name: fields.get('display_name'), username: fields.get('username'),
          description: fields.get('description'), can_initiate: fields.get('can_initiate') === 'on',
          trusted_erp: fields.get('trusted_erp') === 'on' });
        setCredential(result.token);
        const photo = fields.get('avatar');
        form.reset();
        if (photo instanceof File && photo.size) await chatBotApi.avatar(result.id, photo);
      });
    }}>
      <label>{t('chat.displayName')}<input className={chatInput} name="display_name" maxLength={120} required /></label>
      <label>{t('chat.botUsername')}<input className={chatInput} name="username" pattern="[a-z0-9_]{2,29}bot" maxLength={32} required /></label>
      <label>{t('chat.botDescription')}<input className={chatInput} name="description" maxLength={512} /></label>
      <label className="min-w-0">{t('chat.avatar')}<input className={chatInput} name="avatar" type="file" accept="image/jpeg,image/png,image/webp" /></label>
      <label className="flex min-h-10 items-center gap-2"><input name="can_initiate" type="checkbox" />{t('chat.botCanInitiate')}</label>
      <label className="flex min-h-10 items-center gap-2"><input name="trusted_erp" type="checkbox" />{t('chat.botTrustedErp')}</label>
      <button className={chatPrimary} disabled={busy}>{t('chat.createBot')}</button>
    </form>
    {credential && <div className="space-y-1 rounded-lg border border-slate-200 bg-slate-50 p-2">
      <p>{t('chat.botTokenOnce')}</p>
      <input aria-label={t('chat.botToken')} className={chatInput + ' font-mono'} readOnly value={credential} />
      <button className={chatButton} onClick={() => {
        void navigator.clipboard.writeText(credential).then(() => setCopied(true)).catch(setFailure);
      }}>{t(copied ? 'chat.codeCopied' : 'chat.botCopyToken')}</button>
    </div>}
    {failure != null && <p role="alert" className="text-rose-700">{chatError(t, failure)}</p>}
    <ul className="divide-y divide-slate-200">
      {bots.map(bot => <li key={bot.id} className="flex min-w-0 items-center gap-2 py-2">
        <ChatAvatar id={bot.id} name={bot.display_name} source={bot.avatar} />
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <p className="font-semibold">{bot.display_name} <span className="text-xs text-slate-600">@{bot.username}</span></p>
          {bot.description && <p className="text-xs text-slate-600">{bot.description}</p>}
          {bot.trusted_erp && <p className="text-xs text-slate-600">{t('chat.botTrustedErp')}</p>}
          {bot.can_initiate && <p className="text-xs text-slate-600">{t('chat.botCanInitiate')}</p>}
          <p className="text-xs">{t(bot.status === 'active' ? 'chat.active' : 'chat.locked')}
            {' · '}{t(bot.webhook_enabled ? 'chat.webhookEnabled' : 'chat.webhookDisabled')}</p>
          {bot.last_error && <p className="text-xs text-rose-700">{t('chat.webhookError', { error: bot.last_error === 'delivery_failed' ? t('chat.webhookDeliveryFailed') : bot.last_error })}</p>}
        </div>
        <button type="button" className={chatButton + ' min-w-10 shrink-0 px-2'} disabled={busy}
          aria-label={t('chat.actions')} onClick={() => setMenu(bot)}><MoreHorizontal size={18} /></button>
      </li>)}
    </ul>
    {menu && <BottomSheet desktop="center" onClose={() => setMenu(undefined)}
      panelClass="rounded-t-2xl bg-white pb-[env(safe-area-inset-bottom)] md:w-[min(24rem,95vw)] md:rounded-2xl">
      <div className="grid gap-2 p-3" aria-label={t('chat.actions')}>
        <button type="button" className={chatButton} onClick={() => {
          const bot = menu;
          setMenu(undefined);
          void manage(() => chatBotApi.enable(bot.id, bot.status !== 'active'));
        }}>{t(menu.status === 'active' ? 'chat.botDisable' : 'chat.botEnable')}</button>
        <button type="button" className={chatButton} onClick={async () => {
          const bot = menu;
          setMenu(undefined);
          if (await showConfirm(t('chat.botConfirmRotate'))) void manage(async () => setCredential((await chatBotApi.rotate(bot.id)).token));
        }}>{t('chat.botRotate')}</button>
        <label className={chatButton + ' cursor-pointer'}>
          {t('chat.changeAvatar')}
          <input className="sr-only" type="file" accept="image/jpeg,image/png,image/webp" onChange={event => {
            const file = event.target.files?.[0];
            if (file) { const id = menu.id; setMenu(undefined); void manage(() => chatBotApi.avatar(id, file)); }
          }} />
        </label>
        <button type="button" className={chatButton + ' text-rose-700'} onClick={async () => {
          const bot = menu;
          setMenu(undefined);
          if (await showConfirm(t('chat.botConfirmDelete', { name: bot.display_name }))) void manage(() => chatBotApi.remove(bot.id));
        }}>{t('chat.botDelete')}</button>
      </div>
    </BottomSheet>}
  </section>;
}
