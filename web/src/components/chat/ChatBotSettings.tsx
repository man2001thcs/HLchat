import { useEffect, useRef, useState } from 'react';
import { MoreHorizontal, Power, KeyRound, ImagePlus, Trash2, X } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatBotApi, chatError, type ChatBot } from '../../services/chatApi.ts';
import { BottomSheet } from '../common/BottomSheet.tsx';
import { showConfirm } from '../common/dialogs.tsx';
import { ExpressionPanel } from './ExpressionPicker.tsx';
import { ChatAvatar } from './ChatAvatar.tsx';
import { notifyChatStateChanged } from '../../chat/chatStateEvents.ts';
import { chatButton, chatInput, chatPrimary } from './ChatLogin.tsx';

const avatarTypes = 'image/jpeg,image/png,image/webp,image/gif';
const validAvatar = (file: File) => avatarTypes.split(',').includes(file.type)
  && file.size <= (file.type === 'image/gif' ? 10 : 20) * 1024 * 1024;
const menuItem = 'flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-lg px-3 text-left text-sm hover:bg-slate-100 focus-within:ring-2';
const badge = 'rounded-full bg-slate-100 px-2 py-1 text-[0.6875rem] font-semibold';

export function ChatBotSettings() {
  const t = useT();
  const [bots, setBots] = useState<ChatBot[]>([]);
  const [menu, setMenu] = useState<ChatBot>();
  const anchor = useRef<HTMLButtonElement>(null);
  const [mobile, setMobile] = useState(() => !matchMedia('(min-width: 768px)').matches);
  const [photo, setPhoto] = useState<File>();
  const [preview, setPreview] = useState('');
  const avatarInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!photo) { setPreview(''); return; }
    const url = URL.createObjectURL(photo);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [photo]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  useEffect(() => {
    const query = matchMedia('(min-width: 768px)');
    const update = () => setMobile(!query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  const closeMenu = () => { setMenu(undefined); anchor.current?.focus({ preventScroll: true }); };
  const issue = (name: string) => errors[name] && <span role="alert" className="block text-xs text-rose-700">{errors[name]}</span>;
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
    try { await action(); setBots(await chatBotApi.admin()); notifyChatStateChanged(); }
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

  return <section className="min-w-0 space-y-3 text-sm text-slate-900">
    <h3 className="text-sm font-bold sm:text-base">{t('chat.createBot')}</h3>
    <div className="flex flex-wrap gap-2">
      {([false, true] as const).map(ai => <button key={String(ai)} type="button" className={chatButton}
        disabled={busy || bots.some(bot => bot.username === (ai ? 'npc_ai_bot' : 'npc_erp_bot'))}
        onClick={() => createSystemBot(ai)}>
        {t(ai ? 'chat.createAiBot' : 'chat.createErpBot')}
      </button>)}
    </div>
    <form noValidate className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-slate-50 p-3 sm:grid-cols-2" onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const fields = new FormData(form);
      const name = String(fields.get('display_name') ?? '');
      const username = String(fields.get('username') ?? '').toLowerCase();
      const description = String(fields.get('description') ?? '');
      const photo = fields.get('avatar');
      const next: Record<string, string> = {};
      if (!name.trim() || Array.from(name).length > 120 || name.includes('\0')) next.display_name = t('chat.botNameRule');
      if (!/^[a-z0-9_]{2,29}bot$/.test(username)) next.username = t('chat.botUsernameRule');
      else if (bots.some(bot => bot.username === username)) next.username = t('chat.botUsernameTaken');
      if (Array.from(description).length > 512 || description.includes('\0')) next.description = t('chat.botDescriptionRule');
      if (photo instanceof File && photo.size && !validAvatar(photo)) next.avatar = t('chat.avatarFileRule');
      setErrors(next);
      if (Object.keys(next).length) {
        form.querySelector<HTMLElement>('[name="' + Object.keys(next)[0] + '"]')?.focus();
        return;
      }
      void manage(async () => {
        const result = await chatBotApi.create({ display_name: name, username, description,
          can_initiate: fields.has('can_initiate'), trusted_erp: fields.has('trusted_erp') }).catch(error => {
          if (!(error instanceof Error) || error.message !== 'CHAT_BOT_USERNAME_TAKEN') throw error;
          setErrors({ username: t('chat.botUsernameTaken') });
          form.querySelector<HTMLInputElement>('[name="username"]')?.focus();
          return undefined;
        });
        if (!result) return;
        setCredential(result.token);
        form.reset();
        setPhoto(undefined);
        if (photo instanceof File && photo.size) {
          await chatBotApi.avatar(result.id, photo).catch(error => {
            if (error instanceof Error && error.message === 'CHAT_INVALID') {
              setErrors({ avatar: t('chat.avatarFileRule') });
            } else setFailure(error);
          });
        }
      });
    }}>
      <label>{t('chat.displayName')}<input className={chatInput} name="display_name" maxLength={120} required aria-invalid={!!errors.display_name} />{issue('display_name')}</label>
      <label>{t('chat.botUsername')}<input className={chatInput} name="username" maxLength={32} required aria-invalid={!!errors.username} aria-describedby="bot-username-rule" />
        <span id="bot-username-rule" role={errors.username === t('chat.botUsernameRule') ? 'alert' : undefined}
          className={'block text-xs ' + (errors.username === t('chat.botUsernameRule') ? 'text-rose-700' : 'text-slate-600')}>{t('chat.botUsernameRule')}</span>
        {errors.username !== t('chat.botUsernameRule') && issue('username')}</label>
      <label>{t('chat.botDescription')}<input className={chatInput} name="description" maxLength={512} aria-invalid={!!errors.description} />{issue('description')}</label>
      <div className="min-w-0">
        <span className="block">{t('chat.avatar')}</span>
        <div className={'mt-1 flex min-h-[3.25rem] min-w-0 items-center gap-3 rounded-lg border bg-white p-2 ' + (errors.avatar ? 'border-rose-400' : 'border-slate-300')}>
          {preview ? <img src={preview} alt="" className="size-10 shrink-0 rounded-full object-cover" />
            : <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-500" aria-hidden="true"><ImagePlus size={18} /></span>}
          <span className="min-w-0 flex-1 truncate text-sm text-slate-600">{photo?.name ?? t('chat.noAvatarFile')}</span>
          {photo && <button type="button" className="flex size-10 shrink-0 items-center justify-center rounded-lg hover:bg-slate-100" aria-label={t('chat.removeAvatar')}
            onClick={() => { setPhoto(undefined); if (avatarInput.current) avatarInput.current.value = ''; setErrors(({ avatar: _, ...rest }) => rest); }}><X size={16} /></button>}
          <label className={chatButton + ' relative inline-flex shrink-0 cursor-pointer items-center'}>
            {photo ? t('chat.changeAvatarFile') : t('chat.chooseAvatar')}
            <input ref={avatarInput} className="sr-only" name="avatar" type="file" accept={avatarTypes} aria-invalid={!!errors.avatar} onChange={event => {
              const file = event.currentTarget.files?.[0];
              if (file && !validAvatar(file)) {
                event.currentTarget.value = '';
                setPhoto(undefined);
                setErrors(current => ({ ...current, avatar: t('chat.avatarFileRule') }));
                return;
              }
              setErrors(({ avatar: _, ...rest }) => rest);
              setPhoto(file);
            }} />
          </label>
        </div>
        {errors.avatar ? issue('avatar') : <span className="mt-1 block text-xs text-slate-600">{t('chat.avatarFileRule')}</span>}
      </div>
      <label className="flex min-h-10 items-center gap-2"><input name="can_initiate" type="checkbox" />{t('chat.botCanInitiate')}</label>
      <label className="flex min-h-10 items-center gap-2"><input name="trusted_erp" type="checkbox" />{t('chat.botTrustedErp')}</label>
      <button className={chatPrimary} disabled={busy}>{t('chat.createBot')}</button>
    </form>
    {credential && <div className="space-y-1 rounded-lg border border-slate-200 bg-slate-50 p-2">
      <div className="flex items-center justify-between gap-2">
        <p role="status">{t('chat.botTokenOnce')}</p>
        <button type="button" className="inline-flex min-h-10 min-w-10 items-center justify-center" aria-label={t('common.close')} onClick={() => setCredential(undefined)}><X size={18} /></button>
      </div>
      <input aria-label={t('chat.botToken')} className={chatInput + ' font-mono'} readOnly value={credential} />
      <button className={chatButton} onClick={() => {
        void navigator.clipboard.writeText(credential).then(() => setCopied(true)).catch(setFailure);
      }}>{t(copied ? 'chat.codeCopied' : 'chat.botCopyToken')}</button>
    </div>}
    {failure != null && <p role="alert" className="text-rose-700">{chatError(t, failure)}</p>}
    <ul className="grid gap-2">
      {bots.map(bot => <li key={bot.id} className="flex min-w-0 items-start gap-3 rounded-xl border border-slate-200 bg-white p-3">
        <ChatAvatar id={bot.id} name={bot.display_name} source={bot.avatar} large />
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <p className="text-sm font-semibold sm:text-base">{bot.display_name}</p><p><span className="text-xs text-slate-600">@{bot.username}</span></p>
          {bot.description && <p className="text-xs text-slate-600">{bot.description}</p>}
          <div className="mt-2 flex flex-wrap gap-1">
            <span className={badge + (bot.status === 'active' ? ' bg-emerald-100 text-emerald-800' : '')}>{t(bot.status === 'active' ? 'chat.active' : 'chat.botDisabled')}</span>
            {bot.trusted_erp && <span className={badge}>{t('chat.trustedErpBadge')}</span>}
            {bot.can_initiate && <span className={badge}>{t('chat.directChatBadge')}</span>}
            <span className={badge}>{t(bot.webhook_enabled ? 'chat.webhookEnabled' : 'chat.webhookDisabled')}</span>
          </div>
          {bot.last_error && <p className="text-xs text-rose-700">{t('chat.webhookError', { error: bot.last_error === 'delivery_failed' ? t('chat.webhookDeliveryFailed') : bot.last_error })}</p>}
        </div>
        <button type="button" className={chatButton + ' min-w-10 shrink-0 px-2'} disabled={busy}
          aria-label={t('chat.actions')} aria-expanded={menu?.id === bot.id} onClick={event => { anchor.current = event.currentTarget; setMenu(bot); }}><MoreHorizontal size={18} /></button>
      </li>)}
    </ul>
    {menu && (() => {
      const actions =       <div className="grid gap-1 p-2" aria-label={t('chat.actions')}>
        <button type="button" className={menuItem} autoFocus onClick={() => {
          const bot = menu;
          closeMenu();
          void manage(() => chatBotApi.enable(bot.id, bot.status !== 'active'));
        }}><Power size={16} />{t(menu.status === 'active' ? 'chat.botDisable' : 'chat.botEnable')}</button>
        <button type="button" className={menuItem} onClick={async () => {
          const bot = menu;
          closeMenu();
          if (await showConfirm(t('chat.botConfirmRotate'))) void manage(async () => setCredential((await chatBotApi.rotate(bot.id)).token));
        }}><KeyRound size={16} />{t('chat.botRotate')}</button>
        <label className={menuItem + ' relative'}>
          <ImagePlus size={16} />{t('chat.changeAvatar')}
          <input className="absolute inset-0 w-full cursor-pointer opacity-0" aria-label={t('chat.changeAvatar')} type="file" accept={avatarTypes} onChange={event => {
            const file = event.target.files?.[0];
            if (file && !validAvatar(file)) { closeMenu(); setFailure(new Error('CHAT_AVATAR_FILE')); return; }
            if (file) { const id = menu.id; closeMenu(); void manage(() => chatBotApi.avatar(id, file)); }
          }} />
        </label>
        <button type="button" className={menuItem + ' border-t border-slate-200 text-rose-700'} onClick={async () => {
          const bot = menu;
          closeMenu();
          if (await showConfirm(t('chat.botConfirmDelete', { name: bot.display_name }))) void manage(() => chatBotApi.remove(bot.id));
        }}><Trash2 size={16} />{t('chat.botDelete')}</button>
      </div>;
      return mobile
        ? <BottomSheet onClose={closeMenu} zClass="z-[120]" panelClass="rounded-t-2xl bg-white pb-[env(safe-area-inset-bottom)]"><div role="dialog" aria-modal="true" aria-label={t('chat.actions')} className="text-slate-900" onKeyDown={event => {
          if (event.key !== 'Tab') return;
          const controls = event.currentTarget.querySelectorAll<HTMLElement>('button, input');
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
          if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        }}>{actions}</div></BottomSheet>
        : <ExpressionPanel title={t('chat.actions')} anchor={anchor} close={closeMenu} alignEnd compact floating widthRem={15} zClass="z-[120]">{actions}</ExpressionPanel>;
    })()}
  </section>;
}
