import { ConversationContentBrowser } from './ConversationContent.tsx';
import { conversationTitle } from './ChatBasics.tsx';
import { Camera } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useT } from '../../i18n/index.ts';
import { chatApi, chatBotApi, chatError, type ChatConversation, type ChatPerson } from '../../services/chatApi.ts';
import { Modal } from './ChatModal.tsx';
import { showConfirm } from '../common/dialogs.tsx';
import { actionButton, field } from './Composer.tsx';
import { isMuted } from './chatModel.ts';

function Directory({ selected, setSelected, exclude }: {
  selected: ChatPerson[]; setSelected: (people: ChatPerson[]) => void; exclude: string[];
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [botDirectory, setBotDirectory] = useState(false);
  const [users, setUsers] = useState<ChatPerson[]>([]);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const search = botDirectory ? chatBotApi.list(controller.signal).then(rows => ({
        users: rows.filter(bot => [bot.display_name, bot.username].some(value => value.toLowerCase().includes(query.toLowerCase().replace(/^@/, ''))))
          .map(bot => ({ id: bot.id, name: bot.display_name, department: '@' + bot.username, avatar: bot.avatar, is_bot: true })),
      })) : chatApi.users(query, controller.signal);
      search.then(result => {
        if (controller.signal.aborted) return;
        setUsers(result.users);
        setError(null);
      }).catch(error => { if (!controller.signal.aborted) setError(error); });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, botDirectory]);

  const toggle = (person: ChatPerson) => {
    if (selected.some(row => row.id === person.id)) setSelected(selected.filter(row => row.id !== person.id));
    else if (selected.length < 199) setSelected([...selected, person]);
  };
  return <div className="space-y-2">
    <div className="flex flex-wrap gap-2">
      {[false, true].map(bot => <button key={String(bot)} type="button" className={actionButton + ' text-xs'}
        aria-pressed={botDirectory === bot} onClick={() => { setBotDirectory(bot); setUsers([]); setQuery(''); }}>
        {t(bot ? 'chat.botDirectory' : 'chat.peopleDirectory')}
      </button>)}
    </div>
    <input className={field} value={query} maxLength={200} placeholder={t('chat.findPeople')} aria-label={t('chat.findPeople')}
      onChange={event => setQuery(event.target.value)} />
    <div className="flex flex-wrap gap-1">{selected.map(person => <button key={person.id} type="button" className={actionButton + ' max-w-full truncate'}
      aria-label={t('chat.removePerson', { name: person.name })} onClick={() => toggle(person)}>{person.name} ×</button>)}</div>
    {error ? <p role="alert" className="text-sm">{chatError(t, error)}</p> :
      <div className="max-h-64 overflow-y-auto overscroll-contain">{users.filter(person => !person.retired && !exclude.includes(person.id)).map(person =>
        <label key={person.id} className="flex min-h-10 items-center gap-2 border-b border-slate-200 p-2 text-sm">
          <input type="checkbox" checked={selected.some(row => row.id === person.id)} onChange={() => toggle(person)} />
          {person.avatar && <img className="h-8 w-8 shrink-0 rounded-full object-cover" src={person.avatar} alt="" />}
          <span className="min-w-0 [overflow-wrap:anywhere]">{person.name}{person.department && <span className="block text-xs text-slate-600">{person.department}</span>}</span>
        </label>,
      )}</div>}
  </div>;
}

export function CreateConversation({ userId, onClose, created }: { userId: string; onClose: () => void; created: (id: string) => void }) {
  const t = useT();
  const [group, setGroup] = useState(false);
  const [title, setTitle] = useState('');
  const [selected, setSelected] = useState<ChatPerson[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const { id } = await chatApi.create(group
        ? { kind: 'group', title: title.trim(), memberIds: selected.map(person => person.id) }
        : { kind: 'direct', userId: selected[0].id });
      created(id);
    } catch (error) { setError(error); }
    finally { setBusy(false); }
  };
  return <Modal title={t(group ? 'chat.createGroup' : 'chat.newConversation')} onClose={() => { if (!busy) onClose(); }}
    footer={<button type="button" className={actionButton} disabled={busy || (group ? !title.trim() || !selected.length : selected.length !== 1)}
      onClick={() => void submit()}>{t(busy ? 'chat.loading' : group ? 'chat.createGroup' : 'chat.openChat')}</button>}>
    <div className="flex flex-wrap gap-2">
      {[false, true].map(value => <button key={String(value)} type="button" aria-pressed={group === value}
        className={actionButton + ' text-xs sm:text-sm ' + (group === value ? 'bg-slate-200' : 'bg-white')}
        onClick={() => { setGroup(value); setSelected([]); }}>{t(value ? 'chat.group' : 'chat.direct')}</button>)}
    </div>
    {group && <input className={field} maxLength={200} value={title} aria-label={t('chat.groupName')} placeholder={t('chat.groupName')} onChange={event => setTitle(event.target.value)} />}
    <Directory exclude={[userId]} selected={selected} setSelected={people => setSelected(group ? people : people.slice(-1))} />
    {error != null && <p role="alert" className="text-sm text-rose-700">{chatError(t, error)}</p>}
  </Modal>;
}

export function ConversationInfo({ row, userId, onClose, refresh, leave, revision }: {
  row: ChatConversation; userId: string; revision?: number; onClose: () => void; refresh: () => Promise<void>; leave: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState(row.title || '');
  const [selected, setSelected] = useState<ChatPerson[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const group = row.kind === 'group';
  const admin = group && row.role === 'admin';
  const act = async (operation: () => Promise<unknown>, done?: () => void) => {
    setBusy(true);
    setError(null);
    try { await operation(); await refresh(); done?.(); }
    catch (error) { setError(error); }
    finally { setBusy(false); }
  };
  const remove = async (person: ChatPerson) => {
    if (!await showConfirm(t(person.id === userId ? 'chat.confirmLeave' : 'chat.confirmRemove', { name: person.name }))) return;
    await act(() => chatApi.members(row.id, { memberIds: [person.id] }, true), person.id === userId ? leave : undefined);
  };
  return <Modal title={t(group ? 'chat.groupInfo' : 'chat.conversationInfo')} onClose={() => { if (!busy) onClose(); }}
    footer={
      <>
        {row.kind !== 'saved' && <><button type="button" disabled={busy} className={actionButton} onClick={() => void act(() => chatApi.me(row.id, { pinned: !row.pinned }))}>{t(row.pinned ? 'chat.unpinConversation' : 'chat.pinConversation')}</button>
        <button type="button" disabled={busy} className={actionButton} onClick={() => void act(
          () => chatApi.me(row.id, { archived: !row.archived }), leave
        )}>{t(row.archived ? 'chat.unarchiveConversation' : 'chat.archiveConversation')}</button></>}
        <button type="button" disabled={busy} className={actionButton} onClick={() => void act(
          () => chatApi.me(row.id, { markedUnread: true }), leave
        )}>{t('chat.markUnread')}</button>
        {group && <button type="button" disabled={busy} className={actionButton + ' text-rose-700'} onClick={() => void remove({ id: userId, name: '' })}>{t('chat.leave')}</button>}
      </>
    }>
    <h2 className="text-sm font-bold sm:text-base [overflow-wrap:anywhere]">{conversationTitle(t, row)}</h2>
    {row.kind === 'saved' && <p className="text-sm text-slate-600">{t('chat.cloudDescription')}</p>}
    <ConversationContentBrowser id={row.id} revision={revision} />
    <label className="block text-sm">{t('chat.mute')}
      <select className={field} value={isMuted(row) ? 'active' : '0'} disabled={busy} onChange={event => {
        const value = event.target.value;
        const mutedUntil = value === '0' ? null : value === 'forever' ? '9999-12-31T00:00:00Z' :
          new Date(Date.now() + Number(value) * 3600_000).toISOString();
        void act(() => chatApi.me(row.id, { mutedUntil }));
      }}>
        {isMuted(row) && <option value="active" disabled>{t('chat.muted')}</option>}
        <option value="0">{t('chat.unmute')}</option>
        <option value="1">{t('chat.muteOneHour')}</option>
        <option value="8">{t('chat.muteEightHours')}</option>
        <option value="24">{t('chat.muteDay')}</option>
        <option value="forever">{t('chat.muteForever')}</option>
      </select>
    </label>
    {row.kind === 'department' && <p className="text-sm text-slate-600">{t('chat.departmentManaged')}</p>}
    {admin && <form className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]" onSubmit={event => {
      event.preventDefault();
      if (title.trim() && title.trim() !== row.title) void act(() => chatApi.update(row.id, { title: title.trim() }));
    }}>
      <input className={field} value={title} maxLength={200} aria-label={t('chat.groupName')} onChange={event => setTitle(event.target.value)} />
      <button className={actionButton} disabled={busy || !title.trim() || title.trim() === row.title}>{t('common.save')}</button>
    </form>}
    {admin && <label className={actionButton + ' relative inline-flex max-w-full cursor-pointer items-center gap-2 focus-within:ring-2'}>
      <Camera size={16} aria-hidden="true" />{t('chat.groupPhoto')}
      <input type="file" aria-label={t('chat.groupPhoto')} className="absolute inset-0 w-full cursor-pointer opacity-0" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" disabled={busy} onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        if (!file.size || file.size > (file.type === "image/gif" ? 10 : 50) * 1024 * 1024) { setError(new Error(file.type === 'image/gif' ? 'CHAT_AVATAR_FILE' : 'CHAT_INVALID')); return; }
        void act(async () => {
          const { key } = await chatApi.upload(row.id, file, () => {}, new AbortController().signal);
          await chatApi.update(row.id, { avatarKey: key });
        });
      }} />
    </label>}
    <ul className="divide-y divide-slate-200">
      {row.members.map(person => <li key={person.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{person.name}
          {person.retired && <span className="ml-1 text-xs">{t('chat.retired')}</span>}
          <span className="block text-xs text-slate-600">{t(person.is_bot ? 'chat.botBadge' : person.role === 'admin' ? 'chat.admin' : 'chat.member')}</span>
        </span>
        {admin && person.id !== userId && <>
          {!person.is_bot && <button type="button" disabled={busy || person.retired} className={actionButton} onClick={() => void act(() => chatApi.members(row.id, {
            memberIds: [person.id], role: person.role === 'admin' ? 'member' : 'admin',
          }))}>{t(person.role === 'admin' ? 'chat.demote' : 'chat.promote')}</button>}
          <button type="button" disabled={busy} className={actionButton} onClick={() => void remove(person)}>{t('chat.remove')}</button>
        </>}
      </li>)}
    </ul>
    {admin && <>
      <Directory exclude={row.members.map(person => person.id)} selected={selected} setSelected={setSelected} />
      <button type="button" disabled={busy || !selected.length || row.member_count + selected.length > 200} className={actionButton}
        onClick={() => void act(() => chatApi.members(row.id, { memberIds: selected.map(person => person.id) }), () => setSelected([]))}>{t('chat.addMembers')}</button>
    </>}
    {error != null && <p role="alert" className="text-sm text-rose-700">{chatError(t, error)}</p>}
  </Modal>;
}
