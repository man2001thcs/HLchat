import { useLayoutEffect, useRef, useState } from 'react';
import { Link2, StickyNote } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatApi, chatError, type ConversationContentKind, type ConversationContentPage } from '../../services/chatApi.ts';
import { useTransitionDirection } from '../../utils/chatTransitions.ts';
import { fmtDate } from '../../utils/localeDate.ts';
import { ChatMedia } from './ChatMedia.tsx';
import { actionButton, field } from './Composer.tsx';

const tabs = [
  ['all', 'chat.filterAll'],
  ['media', 'chat.contentMedia'],
  ['file', 'chat.contentFiles'],
  ['link', 'chat.contentLinks'],
  ['note', 'chat.contentNotes'],
] as const;

export function ContentTabs({ tab, select }: { tab: ConversationContentKind; select: (kind: ConversationContentKind) => void }) {
  const t = useT();
  return <nav className="flex min-w-0 flex-wrap gap-1" aria-label={t('chat.conversationContent')}>
    {tabs.map(([kind, label]) => <button type="button" key={kind} aria-pressed={tab === kind}
      className={'min-h-10 rounded-full px-2.5 text-xs font-semibold sm:text-sm ' + (tab === kind ? 'bg-slate-200' : 'hover:bg-slate-100')}
      onClick={() => select(kind)}>{t(label)}</button>)}
  </nav>;
}

export function ConversationContent({ id, kind, revision = 0 }: { id: string; kind: ConversationContentKind; revision?: number }) {
  const t = useT();
  const [q, setQuery] = useState('');
  const [page, setPage] = useState<ConversationContentPage>();
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(true);
  const request = useRef<AbortController | null>(null);
  const content = useTransitionDirection<HTMLDivElement>(tabs.findIndex(([key]) => key === kind), 12);
  const load = async (before = '') => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const result = await chatApi.conversationContent(id, kind, q.trim(), before, controller.signal);
      if (!controller.signal.aborted) {
        setPage(previous => ({
          next_before: result.next_before,
          items: before && previous ? [...previous.items, ...result.items] : result.items,
        }));
      }
    } catch (error) {
      if (!controller.signal.aborted) setError(error);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  useLayoutEffect(() => {
    setBusy(true);
    setError(undefined);
    setPage(undefined);
    const timer = setTimeout(() => void load(), q ? 180 : 0);
    return () => { clearTimeout(timer); request.current?.abort(); };
  }, [id, kind, q, revision]);

  const searchLabel = t(kind === 'all' || kind === 'media' || kind === 'file' ? 'chat.findFileName' : 'chat.findContent');
  return <div className="min-w-0 overflow-x-clip"><div ref={content} className="min-w-0 space-y-2">
    <input type="search" className={field} value={q} maxLength={200} aria-label={searchLabel} placeholder={searchLabel}
      onChange={event => setQuery(event.target.value)} />
    {busy && <p role="status" className="text-sm text-slate-600">{t('chat.loading')}</p>}
    {error != null && <div role="alert" className="space-y-2 text-sm text-rose-700">
      <p>{chatError(t, error)}</p>
      <button type="button" className={actionButton} onClick={() => void load(page?.next_before ?? '')}>{t('chat.retry')}</button>
    </div>}
    {!busy && error == null && !page?.items.length && <p className="py-6 text-center text-sm text-slate-600">{t('chat.noContent')}</p>}
    <ul className="divide-y divide-slate-200">
      {page?.items.map(item => <li key={item.id} className="min-w-0 py-2 [overflow-wrap:anywhere]">
        {item.url ? <a href={item.url} target="_blank" rel="noopener noreferrer"
          className="flex min-h-10 items-center gap-2 text-sm text-sky-700 hover:underline"><Link2 size={16} className="shrink-0" />{item.name}</a>
          : item.kind === 'note' ? <div className="flex items-start gap-2 whitespace-pre-wrap text-sm">
            <StickyNote size={16} className="mt-0.5 shrink-0" />{item.name}
          </div> : <ChatMedia file={{ id: item.id, file_name: item.name, file_size: item.size ?? 0, mime_type: item.mime ?? '' }} />}
        <time className="text-xs text-slate-600" dateTime={item.created_at}>{fmtDate(item.created_at)}</time>
      </li>)}
    </ul>
    {page?.next_before && error == null && <button type="button" disabled={busy} className={actionButton}
      onClick={() => void load(page.next_before ?? '')}>{t('chat.moreContent')}</button>}
  </div></div>;
}

export function ConversationContentBrowser({ id, revision }: { id: string; revision?: number }) {
  const [tab, setTab] = useState<ConversationContentKind>('all');
  return <section className="space-y-2 border-y border-slate-200 py-2">
    <ContentTabs tab={tab} select={setTab} />
    <ConversationContent id={id} kind={tab} revision={revision} />
  </section>;
}
