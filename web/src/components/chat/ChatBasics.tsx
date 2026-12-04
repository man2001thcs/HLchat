import { LoadingInline } from './ChatLoading.tsx';
import { useEffect, useState, type ReactNode } from 'react';
import { useT } from '../../i18n/index.ts';
import { chatApi, chatAuthApi, chatBasicsApi, chatError, type ChatConversation, type ChatMessage,
  type ChatPerson, type ChatPersonProfile, type ChatPrivacy } from '../../services/chatApi.ts';
import { fmtDateTime } from '../../utils/localeDate.ts';
import type { CallMedia } from '../../services/chatCallProtocol.ts';
import { showAlert, showConfirm } from '../common/dialogs.tsx';
import { ChatAvatar } from './ChatAvatar.tsx';
import { Modal } from './ChatModal.tsx';
import { actionButton, field } from './Composer.tsx';
import { messageText } from './chatModel.ts';

export function conversationTitle(t: ReturnType<typeof useT>, row: ChatConversation) {
  return row.kind === 'saved' ? t('chat.savedMessages') : row.title || t('chat.unnamed');
}

function useOperation() {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try { await action(); }
    catch (error) { void showAlert(chatError(t, error)); }
    finally { setBusy(false); }
  };
  return { busy, run };
}

export function ForwardDialog({ rows, source, ids, close, sent }: {
  rows: ChatConversation[]; source: string; ids: string[]; close: () => void; sent: () => void;
}) {
  const t = useT();
  const { busy, run } = useOperation();
  return <Modal title={t('chat.forward')} onClose={() => { if (!busy) close(); }}>
    {rows.filter(row => row.kind !== 'channel' || row.role === 'admin').map(row =>
      <button key={row.id} type="button" className={actionButton + ' block w-full break-words text-left'} disabled={busy}
        onClick={() => void run(async () => { await chatBasicsApi.forward(source, row.id, ids); close(); sent(); })}>
        {conversationTitle(t, row)}
      </button>)}
  </Modal>;
}

export function ChatDirectory({ userId, close, open }: {
  userId: string; close: () => void; open: (id: string, media?: CallMedia) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<ChatPerson[]>([]);
  const [profile, setProfile] = useState<ChatPersonProfile>();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const { busy, run } = useOperation();
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void chatApi.users(query, controller.signal, offset).then(({ users }) => {
        if (!controller.signal.aborted) { setRows(users); setError(null); setReady(true); }
      }).catch(failure => { if (!controller.signal.aborted) { setError(failure); setReady(true); } });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, offset]);
  const openChat = (id: string, media?: CallMedia) => run(async () => {
    const result = await chatApi.create({ kind: 'direct', userId: id });
    open(result.id, media);
  });
  return <Modal title={profile?.name ?? t('chat.peopleDirectory')} onClose={close}>
    {profile ? <>
      <button type="button" className={actionButton} onClick={() => setProfile(undefined)}>{t('chat.back')}</button>
      <div className="flex items-center gap-2">
        <ChatAvatar id={profile.id} online={profile.online} name={profile.name} source={profile.avatar} />
        <div className="min-w-0 break-words text-sm">
          <p className="font-semibold">{profile.name}</p><p>{profile.department}</p>
          {profile.phone && <p>{profile.phone}</p>}
          {profile.online ? <p>{t('chat.online')}</p> : profile.last_seen_at && <p>{t('chat.lastSeenAt', { date: fmtDateTime(profile.last_seen_at) })}</p>}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={actionButton} disabled={busy || profile.blocked} onClick={() => void openChat(profile.id)}>{t('chat.openChat')}</button>
        <button type="button" className={actionButton} disabled={busy || !profile.callable} onClick={() => void openChat(profile.id, 'audio')}>{t('chat.callAudio')}</button>
        <button type="button" className={actionButton} disabled={busy} onClick={() => void run(async () => {
          if (!profile.blocked && !await showConfirm(t('chat.blockPerson', { name: profile.name }))) return;
          await chatBasicsApi.block(profile.id, !profile.blocked);
          setProfile(await chatBasicsApi.profile(profile.id));
        })}>{t(profile.blocked ? 'chat.unblock' : 'chat.block')}</button>
      </div>
    </> : <>
      <input className={field} maxLength={200} value={query} placeholder={t('chat.findPeople')} aria-label={t('chat.findPeople')} onChange={event => {
        setOffset(0); setReady(false); setError(null); setQuery(event.target.value);
      }} />
      {error != null ? <p role="alert" className="text-sm">{chatError(t, error)}</p> : !ready ? <LoadingInline /> :
        <ul className="divide-y divide-slate-200">{rows.filter(person => person.id !== userId && !person.retired).map(person => <li key={person.id}>
          <button type="button" className="flex min-h-10 w-full min-w-0 items-center gap-2 px-1 py-2 text-left text-sm hover:bg-slate-100" disabled={busy}
            onClick={() => void run(async () => setProfile(await chatBasicsApi.profile(person.id)))}>
            <ChatAvatar id={person.id} name={person.name} source={person.avatar} small />
            <span className="min-w-0 break-words">{person.name}<span className="block text-xs text-slate-600">{person.department}</span></span>
          </button>
        </li>)}</ul>}
      <div className="flex flex-wrap gap-2">
        {offset > 0 && <button type="button" className={actionButton} onClick={() => { setReady(false); setOffset(offset - 50); }}>{t('chat.previousPage')}</button>}
        {ready && rows.length === 50 && <button type="button" className={actionButton} onClick={() => { setReady(false); setOffset(offset + 50); }}>{t('chat.nextPage')}</button>}
      </div>
    </>}
  </Modal>;
}

export function ChannelDirectory({ close, open }: { close: () => void; open: (id: string) => void }) {
  const t = useT();
  const { busy, run } = useOperation();
  const [rows, setRows] = useState<Awaited<ReturnType<typeof chatBasicsApi.channels>>['channels']>();
  const [admin, setAdmin] = useState(false);
  const [title, setTitle] = useState('');
  useEffect(() => {
    void run(async () => setRows((await chatBasicsApi.channels()).channels));
    void chatAuthApi.profile().then(profile => setAdmin(profile.role === 'admin')).catch(() => undefined);
  }, []);
  return <Modal title={t('chat.channels')} onClose={close}>
    {admin && <form className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]" onSubmit={event => {
      event.preventDefault();
      void run(async () => open((await chatBasicsApi.createChannel(title)).id));
    }}>
      <input className={field} maxLength={200} value={title} onChange={event => setTitle(event.target.value)}
        placeholder={t('chat.channelName')} aria-label={t('chat.channelName')} />
      <button type="submit" className={actionButton} disabled={busy || !title.trim()}>{t('chat.createChannel')}</button>
    </form>}
    {!rows?.length && (rows ? <p className="text-sm">{t('chat.noChannels')}</p> : <LoadingInline />)}
    <ul className="divide-y divide-slate-200">{rows?.map(row => <li key={row.id} className="flex items-center gap-2 py-2">
      <span className="min-w-0 flex-1 break-words text-sm">{row.title}</span>
      <button type="button" className={actionButton + ' shrink-0'} disabled={busy} onClick={() => void run(async () => {
        if (!row.joined) await chatBasicsApi.join(row.id);
        open(row.id);
      })}>{t(row.joined ? 'chat.openChat' : 'chat.joinChannel')}</button>
    </li>)}</ul>
  </Modal>;
}

export function MentionInbox({ close, open }: { close: () => void; open: (message: ChatMessage) => void }) {
  const t = useT();
  const { run } = useOperation();
  const [rows, setRows] = useState<ChatMessage[]>();
  useEffect(() => { void run(async () => setRows((await chatBasicsApi.mentions()).messages)); }, []);
  return <Modal title={t('chat.mentions')} onClose={close}>
    {!rows?.length && (rows ? <p className="text-sm">{t('chat.noMentions')}</p> : <LoadingInline />)}
    {rows?.map(message => <button key={message.id} type="button" className={actionButton + ' block w-full break-words py-2 text-left'}
      onClick={() => open(message)}>
      <span className="block font-semibold">{message.sender_name}</span>
      <span className="block text-xs">{messageText(t, message)}</span>
    </button>)}
  </Modal>;
}

export function ChatPrivacySettings() {
  const t = useT();
  const { busy, run } = useOperation();
  const [privacy, setPrivacy] = useState<ChatPrivacy>();
  const [blocked, setBlocked] = useState<ChatPerson[]>();
  useEffect(() => {
    void run(async () => {
      const [values, list] = await Promise.all([chatBasicsApi.privacy(), chatBasicsApi.blocks()]);
      setPrivacy(values); setBlocked(list.users);
    });
  }, []);
  const change = (patch: Partial<ChatPrivacy>) => void run(async () => setPrivacy(await chatBasicsApi.privacy(patch)));
  const section = (title: string, content: ReactNode) => <section className="space-y-2">
    <h3 className="text-sm font-bold sm:text-base">{title}</h3>{content}
  </section>;
  if (!privacy) return busy ? <LoadingInline /> : null;
  return <>
    {section(t('chat.privacy'), <div className="space-y-2">
      {(['last_seen', 'calls'] as const).map(key => <label key={key} className="block text-sm">
        {t(key === 'last_seen' ? 'chat.lastSeenPrivacy' : 'chat.callPrivacy')}
        <select className={field} value={privacy[key]} disabled={busy} onChange={event => change({ [key]: event.target.value })}>
          <option value="everyone">{t('chat.everyone')}</option><option value="nobody">{t('chat.nobody')}</option>
        </select>
      </label>)}
      {(['show_phone', 'push_preview'] as const).map(key => <label key={key} className="flex min-h-10 items-center gap-2 text-sm">
        <input type="checkbox" checked={privacy[key]} disabled={busy} onChange={event => change({ [key]: event.target.checked })} />
        {t(key === 'show_phone' ? 'chat.showPhone' : 'chat.pushPreview')}
      </label>)}
    </div>)}
    {section(t('chat.blockList'), blocked?.length ? <ul className="divide-y divide-slate-200">
      {blocked.map(person => <li key={person.id} className="flex items-center gap-2 py-2 text-sm">
        <span className="min-w-0 flex-1 break-words">{person.name}</span>
        <button type="button" className={actionButton} disabled={busy} onClick={() => void run(async () => {
          await chatBasicsApi.block(person.id, false); setBlocked(blocked.filter(row => row.id !== person.id));
        })}>{t('chat.unblock')}</button>
      </li>)}
    </ul> : <p className="text-sm">{t('chat.noBlocks')}</p>)}
  </>;
}
