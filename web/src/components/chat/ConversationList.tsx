import { LoadingInline } from './ChatLoading.tsx';
import { useTransitionDirection } from '../../utils/chatTransitions.ts';
import { conversationTitle } from './ChatBasics.tsx';
import { useCallback, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Archive, AtSign, BellOff, BookUser, Cloud, FileText, Image, MessageSquarePlus, MessagesSquare, Mic, Phone, Pin, Search, X } from 'lucide-react';
import { embedded } from '../../chat/mode.ts';
import { postEmbedMessage } from '../../chat/embedBridge.ts';
import { useT } from '../../i18n/index.ts';
import { type ChatConversation, type ChatMessage } from '../../services/chatApi.ts';
import { fmtDate, fmtTime } from '../../utils/localeDate.ts';
import { iconButton } from './Composer.tsx';
import { ChatAvatar } from './ChatAvatar.tsx';
import { isMuted, messageText } from './chatModel.ts';
import { MessageSearch } from './MessageSearch.tsx';
import { ConversationContextMenu } from './ConversationContextMenu.tsx';

const filters = [
  ['all', 'chat.filterAll'],
  ['unread', 'chat.filterUnread'],
  ['mentions', 'chat.mentions'],
  ['channels', 'chat.channels'],
  ['archive', 'chat.archiveFolder'],
] as const;

export function ConversationList({ rows, userId, selected, select, openNew, openResult, ready, branded, actions, openPanel }: {
  rows: ChatConversation[]; userId: string; selected: string | null; select: (id: string) => void;
  openNew: () => void; openResult: (message: ChatMessage) => void; ready: boolean; branded?: boolean; actions?: ReactNode; openPanel: (panel: 'people' | 'channels' | 'mentions') => void;
}) {
  const t = useT();
  const [context, setContext] = useState<{ id: string; x: number; y: number }>();
  const closeContext = useCallback(() => setContext(undefined), []);
  const contextRow = context && rows.find(row => row.id === context.id);
  const [filter, setFilter] = useState<(typeof filters)[number][0]>('all');
  const [hasChangedFilter, setHasChangedFilter] = useState(false);
  const strip = useRef<HTMLDivElement>(null);
  const filterIndex = filters.findIndex(([value]) => value === filter);
  const listEntrance = useTransitionDirection<HTMLUListElement>(filterIndex, 12);
  useLayoutEffect(() => {
    const container = strip.current;
    const active = container?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    if (!container || !active) return;
    const position = () => {
      container.style.setProperty('--chip-x', active.offsetLeft + 'px');
      container.style.setProperty('--chip-width', active.offsetWidth + 'px');
    };
    position();
    const observer = new ResizeObserver(position);
    container.querySelectorAll('button').forEach(button => observer.observe(button));
    return () => observer.disconnect();
  }, [filter]);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState(false);
  const queryText = query.trim().toLocaleLowerCase();
  const filtered = rows.filter(row => {
    const archived = row.kind !== 'saved' && !!row.archived;
    return (archived === (filter === 'archive'))
      && (filter !== 'unread' || Number(row.unread_count) > 0 || row.marked_unread)
      && (filter !== 'mentions' || Number(row.mention_count) > 0)
      && (filter !== 'channels' || row.kind === 'channel')
      && [conversationTitle(t, row), ...row.members.map(member => member.name)]
        .some(name => name?.toLocaleLowerCase().includes(queryText));
  }).sort((a, b) => Number(b.kind === 'saved') - Number(a.kind === 'saved'));
  const submit = (event: FormEvent) => { event.preventDefault(); setSearch(true); };

  return <aside className="flex h-full min-h-0 min-w-0 flex-col bg-white md:border-r md:border-slate-200" aria-label={t('chat.conversations')}>
    {context && contextRow && <ConversationContextMenu key={context.id + context.x + ',' + context.y} row={contextRow} x={context.x} y={context.y} onClose={closeContext} />}
    <header className="shrink-0 border-b border-slate-200 bg-white px-3 pb-2 pt-[max(0.75rem,env(safe-area-inset-top))]">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {branded && <span className="size-8 shrink-0 rounded-md bg-white">
            <img src={import.meta.env.BASE_URL + 'logo.svg'} alt={t('chat.logoAlt')} className="size-full" />
          </span>}
          <h2 className="min-w-0 truncate text-lg font-bold sm:text-xl">{t(branded ? 'chat.title' : 'chat.conversations')}</h2>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {actions}
          <button type="button" className={iconButton} onClick={() => openPanel('people')} aria-label={t('chat.peopleDirectory')} title={t('chat.peopleDirectory')}><BookUser size={19} /></button>
          <button type="button" className={iconButton} onClick={openNew} aria-label={t('chat.newConversation')} title={t('chat.newConversation')}><MessageSquarePlus size={20} /></button>
          {embedded && <button type="button" className={iconButton} onClick={() => postEmbedMessage(window.parent, { type: 'npc-chat:close', v: 1 })} aria-label={t('common.close')} title={t('common.close')}><X size={20} /></button>}
        </div>
      </div>
      <form className="flex min-w-0 items-center rounded-xl border border-slate-200 bg-slate-50 pl-3 focus-within:border-slate-400" onSubmit={submit}>
        <Search size={17} className="shrink-0 text-slate-600" aria-hidden="true" />
        <input className="min-h-[44px] min-w-0 flex-1 bg-transparent px-2 text-sm" maxLength={200} value={query}
          placeholder={t('chat.findConversation')} aria-label={t('chat.findConversation')} onChange={event => setQuery(event.target.value)} />
        <button type="submit" aria-label={t('chat.searchMessages')} title={t('chat.searchMessages')} className="min-h-[44px] shrink-0 px-2 text-xs font-semibold text-slate-700 hover:underline">{t('chat.searchMessagesShort')}</button>
      </form>
      <div data-no-swipe className="mt-2 flex min-w-0 gap-1.5 overflow-x-auto py-1" aria-label={t('chat.conversationFilters')}>
        <div ref={strip} data-filter-changed={hasChangedFilter || undefined} className="relative isolate flex w-max shrink-0 gap-1.5">
          <span aria-hidden="true" className="hl-chip-indicator pointer-events-none absolute inset-y-0 left-0 rounded-full" />
          {filters.map(([value, key]) => <button type="button" key={value} aria-pressed={filter === value} onClick={() => { setHasChangedFilter(true); setFilter(value); }}
            className={'relative min-h-[44px] shrink-0 rounded-full border px-3 text-xs font-semibold ' + (filter === value
              ? 'border-transparent text-slate-900' : 'border-slate-200 text-slate-700 hover:bg-slate-50')}>
            {t(key)}
          </button>)}
        </div>
      </div>
      {filter === 'channels' && <button type="button" className="flex min-h-[44px] items-center gap-2 px-1 text-xs font-semibold hover:underline"
        onClick={() => openPanel('channels')}><Archive size={16} aria-hidden="true" />{t('chat.browseChannels')}</button>}
      {filter === 'mentions' && <button type="button" className="flex min-h-[44px] items-center gap-2 px-1 text-xs font-semibold hover:underline"
        onClick={() => openPanel('mentions')}><AtSign size={16} aria-hidden="true" />{t('chat.openMentionInbox')}</button>}
    </header>
    <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain">
      <ul ref={listEntrance} className="divide-y divide-slate-100">
        {!filtered.length && <li className="px-4 py-10 text-center text-sm text-slate-600">
          {ready ? <>
            <MessagesSquare size={34} className="mx-auto mb-3 text-slate-500" aria-hidden="true" />
            <p>{t(filter === 'all' && !queryText ? 'chat.noConversations' : 'chat.noMatchingConversations')}</p>
            <button type="button" className="chat-chrome-fill mt-3 min-h-[44px] rounded-xl px-3 py-2 text-sm font-semibold text-white"
              onClick={openNew}>{t('chat.startConversation')}</button>
          </> : <LoadingInline />}
        </li>}
        {filtered.map(row => {
          const unread = Number(row.unread_count);
          const message = row.last_message;
          const PreviewIcon = !message || message.recalled_at || row.draft ? null :
            message.kind === 'voice' ? Mic : message.kind === 'call' ? Phone :
            message.attachments?.some(file => file.mime_type.startsWith('image/')) ? Image :
            message.attachments?.length ? FileText : null;
          const summary = message ? messageText(t, message) || t(PreviewIcon === Image ? 'chat.imagePreview' : 'chat.attachment') : t('chat.noMessages');
          const title = conversationTitle(t, row);
          const directPeer = row.kind === 'direct' ? row.members.find(member => member.id !== userId) : undefined;
          return <li key={row.id}>
            <button type="button" aria-current={row.id === selected} onClick={() => select(row.id)}
              onContextMenu={event => { event.preventDefault(); setContext({ id: row.id, x: event.clientX, y: event.clientY }); }}
              className={'flex min-h-[44px] w-full min-w-0 items-center gap-3 border-l-[3px] px-3 py-2.5 text-left '
                + (row.id === selected ? 'chat-conversation-selected' : 'border-transparent hover:bg-slate-50')}>
              {row.kind === 'saved' ? <Cloud className="size-10 shrink-0 rounded-full bg-sky-100 p-2 text-sky-700" aria-hidden="true" /> :
                <ChatAvatar id={directPeer?.id ?? row.id} name={title} source={directPeer?.avatar} attachmentId={row.avatar_attachment_id} />}
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className={'min-w-0 flex-1 truncate text-sm ' + (unread > 0 || row.marked_unread ? 'font-bold' : 'font-medium')}>{title}</span>
                  {(row.pinned || row.kind === 'saved') && <Pin size={13} aria-label={t('chat.pinnedConversation')} />}
                  {isMuted(row) && <BellOff size={13} aria-label={t('chat.muted')} />}
                  {message && <time dateTime={message.created_at} className="shrink-0 text-xs text-slate-600">{fmtDate(message.created_at) === fmtDate(new Date().toISOString()) ? fmtTime(message.created_at) : fmtDate(message.created_at)}</time>}
                </span>
                <span className="mt-1 flex items-center gap-2">
                  <span className="flex min-w-0 flex-1 items-center gap-1 text-xs text-slate-600">{PreviewIcon && <PreviewIcon size={14} className="shrink-0" aria-hidden="true" />}<span className="truncate">{row.draft ? t('chat.draftSummary', { text: row.draft }) : row.kind === 'saved' ? t('chat.cloudDescription') : summary}</span></span>
                  {!!row.mention_count && <span className="text-xs font-bold text-sky-700" aria-label={t('chat.mentions')}>@</span>}
                  {row.marked_unread && <span className="size-2 rounded-full bg-sky-700" aria-label={t('chat.markUnread')} />}
                  {unread > 0 && <span aria-label={t('chat.unread', { n: unread })} className="rounded-full chat-chrome-fill px-2 py-0.5 text-[0.6875rem] font-bold text-white">{unread > 99 ? '99+' : unread}</span>}
                </span>
              </span>
            </button>
          </li>;
        })}
      </ul>
    </div>
    {search && <MessageSearch query={query} onClose={() => setSearch(false)} open={message => { setSearch(false); openResult(message); }}
      members={rows.flatMap(row => row.members)} titles={new Map(rows.map(row => [row.id, conversationTitle(t, row)]))} />}
  </aside>;
}
