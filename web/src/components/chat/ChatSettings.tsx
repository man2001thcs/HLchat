import { LoadingInline } from './ChatLoading.tsx';
import { MotionSettings } from './MotionSettings.tsx';
import { useTransitionDirection } from '../../utils/chatTransitions.ts';
import { ChatSecuritySettings } from './ChatSecuritySettings.tsx';
import { ChatPrivacySettings } from './ChatBasics.tsx';
import { ChatStickerSettings } from './ChatStickerSettings.tsx';
import { ChatBotSettings } from './ChatBotSettings.tsx';
import { useEffect, useState, type FormEvent } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { BottomSheet } from '../common/BottomSheet.tsx';
import { useT } from '../../i18n/index.ts';
import { chatAuthApi, chatBasicsApi, chatError, chatExpressionApi, type ChatProfile } from '../../services/chatApi.ts';
import { showConfirm } from '../common/dialogs.tsx';
import { Modal } from './ChatModal.tsx';
import { chatButton, chatInput, chatPrimary } from './ChatLogin.tsx';
import { ScrollTabs } from '../common/ScrollTabs.tsx';
import { notifyChatStateChanged } from '../../chat/chatStateEvents.ts';

const fields = (event: FormEvent<HTMLFormElement>) => {
  event.preventDefault();
  return Object.fromEntries(new FormData(event.currentTarget));
};

const settingsTab = (active: boolean) => 'min-h-11 shrink-0 whitespace-nowrap border-b-2 px-3 text-sm font-semibold transition-colors motion-reduce:transition-none disabled:opacity-50 ' +
  (active ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-600 hover:border-slate-300 hover:text-slate-900');

export function ChatSettings({ close, standalone }: { close: () => void; standalone?: boolean }) {
  const t = useT();
  const [profile, setProfile] = useState<ChatProfile>();
  const [accounts, setAccounts] = useState<ChatProfile[]>();
  const [actionAccount, setActionAccount] = useState<ChatProfile>();
  const [mode, setMode] = useState<'profile' | 'privacy' | 'accounts' | 'bots' | 'stickers' | 'adminSettings' | 'security' | 'adminSecurity'>('profile');
  const content = useTransitionDirection(
    ['profile', 'privacy', 'security', 'adminSecurity', 'accounts', 'bots', 'stickers', 'adminSettings'].indexOf(mode), 12,
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [code, setCode] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [previewEnabled, setPreviewEnabled] = useState<boolean>();
  const [gifEnabled, setGifEnabled] = useState<boolean>();
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let active = true;
    void chatAuthApi.profile().then(value => { if (active) setProfile(value); }).catch(error => { if (active) setFailure(error); });
    return () => { active = false; };
  }, []);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setFailure(null);
    setSaved(false);
    try { await action(); notifyChatStateChanged(); }
    catch (error) { setFailure(error); }
    finally { setBusy(false); }
  };
  const changeProfile = (input: object) => run(async () => { setProfile(await chatAuthApi.patch(input)); setSaved(true); });
  const reloadAccounts = async () => setAccounts((await chatAuthApi.accounts()).accounts);
  const accountAction = (action: () => Promise<{ code?: string }>) => run(async () => {
    setCode(undefined);
    setCopied(false);
    setCode((await action()).code);
    await reloadAccounts();
  });
  const verifyPhone = async (account: ChatProfile) => {
    if (!account.pending_phone || !await showConfirm(t('chat.confirmVerifyPhone', { phone: account.pending_phone }))) return;
    void accountAction(() => chatAuthApi.admin({ id: account.id, phone: account.pending_phone }));
  };
  const closeButton = <button type="button" className={chatButton} onClick={close}>{t('common.close')}</button>;

  return <Modal title={t('chat.accountSettings')} onClose={close} footer={closeButton}>
    {profile && <nav className="sticky -top-3 z-20 -mx-3 -mt-3 mb-4 bg-white px-3 pt-2 sm:-top-5 sm:-mx-5 sm:-mt-5 sm:px-5 sm:pt-3"><ScrollTabs label={t('chat.accountSettings')} active={mode}>
      <button type="button" role="tab" aria-selected={mode === 'profile'} className={settingsTab(mode === 'profile')} onClick={() => { setMode('profile'); setCode(undefined); }}>{t('chat.profile')}</button>
      <button type="button" role="tab" aria-selected={mode === 'privacy'} className={settingsTab(mode === 'privacy')} onClick={() => setMode('privacy')}>{t('chat.privacy')}</button>
      <button type="button" role="tab" aria-selected={mode === 'security'} className={settingsTab(mode === 'security')} onClick={() => setMode('security')}>{t('chat.security')}</button>
      {profile.role === 'admin' && <>
      <button type="button" role="tab" aria-selected={mode === 'adminSecurity'} className={settingsTab(mode === 'adminSecurity')} onClick={() => setMode('adminSecurity')}>{t('chat.adminSecurity')}</button>
      <button type="button" role="tab" aria-selected={mode === 'accounts'} className={settingsTab(mode === 'accounts')} disabled={busy} onClick={() => {
        setMode('accounts'); void run(reloadAccounts);
      }}>{t('chat.accounts')}</button>
      <button type="button" role="tab" aria-selected={mode === 'bots'} className={settingsTab(mode === 'bots')}
        onClick={() => { setMode('bots'); setCode(undefined); }}>{t('chat.manageBots')}</button>
      <button type="button" role="tab" aria-selected={mode === 'stickers'} className={settingsTab(mode === 'stickers')}
        onClick={() => { setMode('stickers'); setCode(undefined); }}>{t('chat.sticker')}</button>
      <button type="button" role="tab" aria-selected={mode === 'adminSettings'} className={settingsTab(mode === 'adminSettings')} onClick={() => {
        setMode('adminSettings');
        setCode(undefined);
        void run(async () => {
          const settings = await chatExpressionApi.settings();
          setGifEnabled(settings.gif_search_enabled);
          setPreviewEnabled(settings.link_preview_enabled);
        });
      }}>{t('chat.adminSettings')}</button>
      </>}
    </ScrollTabs></nav>}
    <div ref={content} className="min-w-0 space-y-3">
      {mode === 'profile' && <MotionSettings embedded={!standalone} />}
      {profile && mode === 'security' && <ChatSecuritySettings key="personal" admin={false} profile={profile} standalone={standalone} />}
      {profile?.role === 'admin' && mode === 'adminSecurity' && <ChatSecuritySettings key="system" admin profile={profile} />}
      {mode === 'privacy' && <ChatPrivacySettings />}
      {failure != null && <p role="alert" className="mb-3 text-sm text-rose-700">{chatError(t, failure)}</p>}
      {saved && <p role="status" className="mb-3 text-sm text-emerald-700">{t('chat.settingsSaved')}</p>}
      {profile?.role === 'admin' && mode === 'bots' && <ChatBotSettings />}
      {profile?.role === 'admin' && mode === 'stickers' && <ChatStickerSettings />}
      {profile?.role === 'admin' && mode === 'adminSettings' && <section className="space-y-1">
        <label className="flex min-h-10 items-center gap-2 text-sm">
          <input type="checkbox" role="switch" checked={gifEnabled ?? false} disabled={busy || gifEnabled === undefined}
            aria-describedby="chat-gif-warning" onChange={event => {
              const enabled = event.currentTarget.checked;
              void run(async () => { setGifEnabled((await chatExpressionApi.setGif(enabled)).gif_search_enabled); setSaved(true); });
            }} />{t('chat.gifToggle')}
        </label>
        <label className="flex min-h-10 items-center gap-2 text-sm">
          <input type="checkbox" checked={previewEnabled ?? false} disabled={busy || previewEnabled === undefined}
            onChange={event => {
              const enabled = event.target.checked;
              void run(async () => { await chatBasicsApi.previewSetting(enabled); setPreviewEnabled(enabled); setSaved(true); });
            }} />{t('chat.linkPreviewSetting')}
        </label>
        <p id="chat-gif-warning"  className="text-xs text-slate-600">{t('chat.gifPrivacy')}</p>
      </section>}
      {profile && mode === 'profile' && <div className="space-y-4 text-sm">
        <form key={profile.id} className="grid grid-cols-1 gap-3 sm:grid-cols-2" onSubmit={event => {
          const values = fields(event);
          void changeProfile({ display_name: values.display_name, ...(values.phone ? { phone: values.phone } : {}),
            phone_callable: values.phone_callable === 'on' });
        }}>
          <label>{t('chat.displayName')}<input name="display_name" required maxLength={200} defaultValue={profile.display_name} className={chatInput} /></label>
          <label>{t('chat.phone')}<input name="phone" type="tel" defaultValue={profile.pending_phone || profile.phone || ''} className={chatInput} />
            {profile.pending_phone && <span className="text-xs text-slate-500">{t('chat.phonePending')}</span>}
          </label>
          <label className="flex min-h-10 items-center gap-2">
            <input name="phone_callable" type="checkbox" defaultChecked={profile.phone_callable} />{t('chat.phoneCallable')}
          </label>
          <button className={chatPrimary} disabled={busy}>{t('common.save')}</button>
        </form>
        <section className="space-y-2 border-t border-slate-200 pt-3">
          <h3 className="text-sm font-bold sm:text-base">{t('chat.avatar')}</h3>
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            {profile.avatar_url && <img src={profile.avatar_url} alt="" className="size-10 rounded-full object-cover" />}
            <label className={chatButton + ' inline-flex cursor-pointer items-center'}>
              {t('chat.changeAvatar')}
              <input type="file" className="sr-only" accept="image/png,image/jpeg,image/webp,image/gif" disabled={busy}
                onChange={event => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (file && file.size > (file.type === 'image/gif' ? 10 : 20) * 1024 * 1024) {
                    setFailure(new Error('CHAT_AVATAR_FILE'));
                    return;
                  }
                  if (file) void run(async () => { setProfile(await chatAuthApi.avatar(file)); setSaved(true); });
                }} />
            </label>
          </div>
        </section>
        {profile.has_password && <form className="grid grid-cols-1 gap-3 border-t border-slate-200 pt-3 sm:grid-cols-2"
          onSubmit={event => {
            const form = event.currentTarget;
            const input = fields(event);
            void run(async () => { setProfile(await chatAuthApi.patch(input)); form.reset(); setSaved(true); });
          }}>
          <h3 className="text-sm font-bold sm:col-span-2 sm:text-base">{t('chat.changePassword')}</h3>
          <label>{t('chat.password')}<input name="currentPassword" required type="password" autoComplete="current-password" className={chatInput} /></label>
          <label>{t('chat.newPassword')}<input name="newPassword" required minLength={8} type="password" autoComplete="new-password" className={chatInput} /></label>
          <button className={chatButton} disabled={busy}>{t('chat.changePassword')}</button>
        </form>}
        {standalone && <button className={chatButton} disabled={busy} onClick={async () => {
          if (await showConfirm(t('chat.confirmRevoke'))) void run(chatAuthApi.logout);
        }}>{t('chat.signOut')}</button>}
      </div>}
      {profile?.role === 'admin' && mode === 'accounts' && <div className="space-y-4 text-sm">
        <form className="grid grid-cols-1 gap-3 sm:grid-cols-2" onSubmit={event => {
          const form = event.currentTarget;
          const input = fields(event);
          void accountAction(async () => {
            const result = await chatAuthApi.create(input);
            form.reset();
            return result;
          });
        }}>
          <label>{t('chat.displayName')}<input name="display_name" required maxLength={200} className={chatInput} /></label>
          <label>{t('chat.phone')}<input name="phone" type="tel" required className={chatInput} /></label>
          <button className={chatPrimary} disabled={busy}>{t('chat.addAccount')}</button>
        </form>
        {code && <div className="flex flex-wrap items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 p-3">
          <span className="w-full">{t('chat.codeOnce')}</span><code className="select-all font-mono font-bold">{code}</code>
          <button className={chatButton} onClick={() => void run(async () => { await navigator.clipboard.writeText(code); setCopied(true); })}>
            {t(copied ? 'chat.codeCopied' : 'chat.copyCode')}
          </button>
        </div>}
        <div className="grid gap-2">
          {accounts?.map(account => <article key={account.id} className="min-w-0 space-y-2 rounded-lg border border-slate-200 p-3">
            <div className="flex flex-wrap items-center gap-x-2 break-all">
              <h3 className="text-sm font-semibold">{account.display_name}</h3>
              {account.phone && <span className="text-xs text-slate-600">{account.phone}</span>}
              <span className="text-xs text-slate-600">{t(account.status === 'locked' ? 'chat.locked' : 'chat.active')}</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {account.id !== profile.id && <button className={chatButton} disabled={busy} onClick={async () => {
                if (account.status === 'active' && !await showConfirm(t('chat.confirmLock'))) return;
                void accountAction(() => chatAuthApi.admin({ id: account.id, status: account.status === 'locked' ? 'active' : 'locked' }));
              }}>{t(account.status === 'locked' ? 'chat.unlockAccount' : 'chat.lockAccount')}</button>}
              {account.phone && account.status === 'active' && <button className={chatButton} disabled={busy}
                onClick={() => void accountAction(() => chatAuthApi.admin({ id: account.id, purpose: account.has_password ? 'reset' : 'activate' }))}>
                {t(account.has_password ? 'chat.issueReset' : 'chat.issueActivation')}
              </button>}
              {account.pending_phone && <>
                <button className={chatButton + ' hidden max-w-full break-words sm:inline-flex sm:items-center'} disabled={busy}
                  onClick={() => void verifyPhone(account)}>{t('chat.verifyPhone', { phone: account.pending_phone })}</button>
                <button className={chatButton + ' inline-flex min-w-10 items-center justify-center sm:hidden'}
                  aria-label={t('common.moreActions')} disabled={busy} onClick={() => setActionAccount(account)}>
                  <MoreHorizontal size={18} aria-hidden="true" />
                </button>
              </>}
            </div>
          </article>)}
        </div>
      </div>}
    </div>
    {actionAccount && <BottomSheet onClose={() => setActionAccount(undefined)} zClass="z-[120]">
      {closeSheet => <div className="grid gap-2 p-3">
        <button className={chatButton + ' break-words'} onClick={() => { closeSheet(); void verifyPhone(actionAccount); }}>
          {t('chat.verifyPhone', { phone: actionAccount.pending_phone })}
        </button>
        <button className={chatButton} onClick={closeSheet}>{t('common.close')}</button>
      </div>}
    </BottomSheet>}
    {!profile && failure == null && <LoadingInline />}
  </Modal>;
}
