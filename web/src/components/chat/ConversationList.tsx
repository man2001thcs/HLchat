import { conversationTitle } from './ChatBasics.tsx';
import { useState, type FormEvent, type ReactNode } from 'react';
import { BellOff, MessageSquarePlus, Pin, Search } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { type ChatConversation, type ChatMessage } from '../../services/chatApi.ts';
import { fmtDate, fmtTime } from '../../utils/localeDate.ts';
import { field, iconButton } from './Composer.tsx';
import { ChatAvatar } from './ChatAvatar.tsx';
import { isMuted, messageText } from './chatModel.ts';
import { MessageSearch } from './MessageSearch.tsx';

export function ConversationList({ rows, userId, selected, select, openNew, openResult, ready, heading, actions, openPanel }: {
  rows: ChatConversation[]; userId: string; selected: string | null; select: (id: string) => void;
  openNew: () => void; openResult: (message: ChatMessage) => void; ready: boolean; heading?: string; actions?: ReactNode; openPanel: (panel: 'people' | 'channels' | 'mentions') => void;
}) {
  const t = useT();
  const [archive, setArchive] = useState(false);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState(false);
  const filtered = rows.filter(row => (row.kind === 'saved' ? !archive : !!row.archived === archive) && [conversationTitle(t, row), ...row.members.map(member => member.name)]
    .some(name => name?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())));
  const submit = (event: FormEvent) => { event.preventDefault(); setSearch(true); };

  return <aside className="flex h-full min-h-0 min-w-0 flex-col bg-white md:border-r md:border-slate-200" aria-label={t('chat.conversations')}>
    <header className="shrink-0 border-b border-slate-200 bg-slate-50 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="min-w-0 truncate text-lg font-bold sm:text-xl">{heading ?? t('chat.title')}</h2>
        <div className="flex shrink-0 items-center gap-1">
          {actions}
          <button type="button" className={iconButton} onClick={openNew} aria-label={t('chat.newConversation')} title={t('chat.newConversation')}><MessageSquarePlus size={20} /></button>
        </div>
      </div>
      <form className="flex gap-1" onSubmit={submit}>
        <input className={field} maxLength={200} value={query} placeholder={t('chat.findConversation')} aria-label={t('chat.findConversation')}
          onChange={event => setQuery(event.target.value)} />
        <button type="submit" className={iconButton} aria-label={t('chat.searchMessages')} title={t('chat.searchMessages')}><Search size={18} /></button>
      </form>
      <div className="mt-1 flex flex-wrap gap-x-2">
        <button type="button" className="min-h-10 text-xs font-semibold" aria-pressed={archive} onClick={() => setArchive(!archive)}>
          {t(archive ? 'chat.conversations' : 'chat.archiveFolder')}
        </button>
        {(['people', 'channels', 'mentions'] as const).map((panel, index) =>
          <button type="button" key={panel} className="min-h-10 text-xs font-semibold" onClick={() => openPanel(panel)}>
            {t((['chat.peopleDirectory', 'chat.channels', 'chat.mentions'] as const)[index])}
          </button>)}
      </div>
    </header>
    <ul className="min-h-0 flex-1 divide-y divide-slate-200 overflow-y-auto overscroll-contain">
      {!filtered.length && <li className="p-4 text-sm text-slate-600">{t(ready ? 'chat.noConversations' : 'chat.loading')}</li>}
      {filtered.map(row => {
        const unread = Number(row.unread_count);
        const message = row.last_message;
        const summary = message ? messageText(t, message) || t('chat.attachment') : t('chat.noMessages');
        const directPeer = row.kind === 'direct' ? row.members.find(member => member.id !== userId) : undefined;
        return <li key={row.id}>
          <button type="button" aria-current={row.id === selected} onClick={() => select(row.id)}
            className={'flex min-h-10 w-full min-w-0 items-center gap-3 px-3 py-2 text-left hover:bg-slate-100 ' + (row.id === selected ? 'bg-slate-100' : '')}>
            <span aria-hidden="true" className="shrink-0"><ChatAvatar name={row.title || ''} source={directPeer?.avatar} attachmentId={row.avatar_attachment_id} /></span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate text-sm font-semibold">{conversationTitle(t, row)}</span>
                {row.pinned && <Pin size={13} aria-label={t('chat.pinnedConversation')} />}
                {isMuted(row) && <BellOff size={13} aria-label={t('chat.muted')} />}
                {message && <time dateTime={message.created_at} className="shrink-0 text-xs text-slate-600">{fmtDate(message.created_at) === fmtDate(new Date().toISOString()) ? fmtTime(message.created_at) : fmtDate(message.created_at)}</time>}
              </span>
              <span className="mt-1 flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-xs text-slate-600">{row.draft ? t('chat.draftSummary', { text: row.draft }) : summary}</span>
                {!!row.mention_count && <span className="text-xs font-bold text-sky-700" aria-label={t('chat.mentions')}>@</span>}
                {row.marked_unread && <span className="size-2 rounded-full bg-sky-700" aria-label={t('chat.markUnread')} />}
                {unread > 0 && <span aria-label={t('chat.unread', { n: unread })} className="rounded-full chat-chrome-fill px-2 py-0.5 text-[0.6875rem] font-bold text-white">{unread > 99 ? '99+' : unread}</span>}
              </span>
            </span>
          </button>
        </li>;
      })}
    </ul>
    {search && <MessageSearch query={query} onClose={() => setSearch(false)} open={message => { setSearch(false); openResult(message); }}
      titles={new Map(rows.map(row => [row.id, row.title]))} />}
  </aside>;
}
