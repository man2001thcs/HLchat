import { LoadingInline } from './ChatLoading.tsx';
import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatApi, chatError, type ChatMessage, type ChatPerson, type ChatSearchKind, type ChatSearchParams } from '../../services/chatApi.ts';
import { fmtDateTime } from '../../utils/localeDate.ts';
import { Modal } from './ChatModal.tsx';
import { messageText } from './chatModel.ts';
import { actionButton, field } from './Composer.tsx';

const vietnameseLetters = {
  a: 'àáảãạăằắẳẵặâầấẩẫậ', e: 'èéẻẽẹêềếểễệ', i: 'ìíỉĩị', o: 'òóỏõọôồốổỗộơờớởỡợ',
  u: 'ùúủũụưừứửữự', y: 'ỳýỷỹỵ', d: 'đ',
};
const foldedLetters = new Map(Object.entries(vietnameseLetters).flatMap(([plain, letters]) => [...letters].map(letter => [letter, plain])));
const fold = (value: string) => [...value.normalize('NFC').toLowerCase()].map(letter => foldedLetters.get(letter) ?? letter).join('');
const wordPattern = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
const kinds = { file: 'chat.searchFile', image: 'chat.searchImage', link: 'chat.searchLink' } as const;
const periods = { today: 'chat.searchToday', week: 'chat.searchWeek', month: 'chat.searchMonth', custom: 'chat.searchCustom' } as const;
type Period = keyof typeof periods;
type Filter = 'sender' | 'date';

function searchWords(value: string) {
  return (fold(value).match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => [...word].length <= 50).slice(0, 8);
}

function matches(value: string, terms: string[]) {
  return [...value.matchAll(wordPattern)].filter(word => terms.some(term => fold(word[0]).startsWith(term)));
}

function highlight(value: string, terms: string[], excerpt = false) {
  const matching = matches(value, terms);
  // Start near the first match, keeping ordinary short messages intact.
  const start = excerpt ? Math.max(0, (matching[0]?.index ?? 0) - 48) : 0;
  const end = excerpt ? Math.max(start + 180, (matching[0]?.index ?? 0) + (matching[0]?.[0].length ?? 0)) : value.length;
  let offset = start;
  return <>
    {start > 0 && '…'}
    {matching.filter(word => word.index >= start && word.index < end).map(word => {
      const plain = value.slice(offset, word.index);
      offset = word.index + word[0].length;
      return <span key={word.index}>{plain}<mark className="rounded-sm bg-amber-200 text-slate-900!">{word[0]}</mark></span>;
    })}
    {value.slice(offset, end)}{Math.max(offset, end) < value.length && '…'}
  </>;
}

function vietnamDate(daysAgo: number) {
  const current = new Date(Date.now() + 7 * 3_600_000);
  current.setUTCDate(current.getUTCDate() - daysAgo);
  return current.toISOString().slice(0, 10);
}

export function MessageSearch({ query = '', conv, titles, members, open, onClose }: {
  query?: string; conv?: string; titles?: Map<string, string>; members: ChatPerson[];
  open: (message: ChatMessage) => void; onClose: () => void;
}) {
  const t = useT();
  const [value, setValue] = useState(query);
  const [archive, setArchive] = useState(false);
  const [from, setFrom] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<ChatSearchKind | ''>('');
  const [period, setPeriod] = useState<Period | ''>('');
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');
  const [expanded, setExpanded] = useState<Filter | null>(null);
  const [page, setPage] = useState<{ messages: ChatMessage[]; nextBefore: string | null } | null>(null);
  const [more, setMore] = useState<{ request: ChatSearchParams; before: string } | null>(null);
  const [error, setError] = useState<unknown>(null);

  const senders = useMemo(() => [...new Map(members.map(member => [member.id, member])).values()], [members]);
  const q = value.trim();
  const activeSince = period ? since : '';
  const activeUntil = period ? until : '';
  const canSearch = !!(q || from || activeSince || activeUntil || kind || conv);
  const request = useMemo<ChatSearchParams>(() => ({
    q, includeArchive: archive, conversationId: conv, from, since: activeSince, until: activeUntil, kind: kind || undefined,
  }), [q, archive, conv, from, activeSince, activeUntil, kind]);
  const words = searchWords(q);
  const terms = from || conv || words.some(word => [...word].length >= 2) ? words : [];

  useEffect(() => {
    setPage(null);
    setMore(null);
    setError(null);
    if (!canSearch) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      chatApi.search(request, controller.signal)
        .then(response => { if (!controller.signal.aborted) setPage(response); })
        .catch(failure => { if (!controller.signal.aborted) setError(failure); });
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [request, canSearch]);

  useEffect(() => {
    if (!more || more.request !== request) return;
    const controller = new AbortController();
    chatApi.search({ ...request, before: more.before }, controller.signal).then(response => {
      if (!controller.signal.aborted) {
        setPage(previous => {
          const messages = previous?.messages ?? [];
          const seen = new Set(messages.map(message => message.id));
          return { messages: [...messages, ...response.messages.filter(message => !seen.has(message.id))], nextBefore: response.nextBefore };
        });
        setMore(null);
      }
    }).catch(failure => {
      if (!controller.signal.aborted) {
        setError(failure);
        setMore(null);
      }
    });
    return () => controller.abort();
  }, [more, request]);

  const selectPeriod = (next: Period | '') => {
    setPeriod(next);
    if (next !== 'custom') {
      setSince(next ? vietnamDate(next === 'month' ? 29 : next === 'week' ? 6 : 0) : '');
      setUntil(next ? vietnamDate(0) : '');
      setExpanded(null);
    }
  };
  const chips = [
    { label: senders.find(member => member.id === from)?.name, clear: () => setFrom('') },
    { label: period && (since || until) ? (period === 'custom' ? [since, until].filter(Boolean).join(' – ') : t(periods[period])) : null, clear: () => selectPeriod('') },
    { label: kind ? t(kinds[kind]) : null, clear: () => setKind('') },
    { label: archive ? t('chat.searchArchive') : null, clear: () => setArchive(false) },
  ];

  return <Modal title={t('chat.searchMessages')} onClose={onClose} lightHeader>
    <input value={value} maxLength={200} className={field} onChange={event => setValue(event.target.value)} aria-label={t('chat.search')} placeholder={t('chat.searchMessages')} />
    <div className="flex max-w-full items-center gap-2 overflow-x-auto whitespace-nowrap" data-no-swipe>
      <button type="button" className={actionButton} aria-expanded={expanded === 'sender'} onClick={() => setExpanded(expanded === 'sender' ? null : 'sender')}>{t('chat.searchSender')}</button>
      <button type="button" className={actionButton} aria-expanded={expanded === 'date'} onClick={() => setExpanded(expanded === 'date' ? null : 'date')}>{t('chat.searchDate')}</button>
      <select className={actionButton + ' shrink-0 bg-white'} aria-label={t('chat.searchKind')} value={kind} onChange={event => setKind(event.target.value as ChatSearchKind | '')}>
        <option value="">{t('chat.searchKind')} · {t('chat.searchAll')}</option>
        {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}
      </select>
      <label className="flex min-h-10 shrink-0 items-center gap-2 px-1 text-sm"><input type="checkbox" checked={archive} onChange={event => setArchive(event.target.checked)} />{t('chat.searchArchive')}</label>
    </div>
    {expanded === 'sender' && <div className="space-y-2 rounded-lg border border-slate-200 p-2">
      <input className={field} value={name} onChange={event => setName(event.target.value)} placeholder={t('chat.searchSenderName')} aria-label={t('chat.searchSenderName')} />
      <div className="max-h-40 overflow-y-auto overscroll-contain">
        {senders.filter(member => fold(member.name).includes(fold(name.trim()))).map(member =>
          <button type="button" key={member.id} className="block min-h-10 w-full truncate rounded-lg px-2 text-left text-sm hover:bg-slate-100"
            aria-pressed={from === member.id} onClick={() => { setFrom(member.id); setExpanded(null); }}>{member.name}</button>)}
      </div>
    </div>}
    {expanded === 'date' && <div className="space-y-2 rounded-lg border border-slate-200 p-2">
      <div className="flex flex-wrap gap-2">
        {Object.entries(periods).map(([key, label]) => <button type="button" key={key} className={actionButton}
          aria-pressed={period === key} onClick={() => selectPeriod(key as Period)}>{t(label)}</button>)}
      </div>
      {period === 'custom' && <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="min-w-0 text-sm">{t('chat.searchSince')}<input type="date" className={field} value={since} max={until || undefined} onChange={event => setSince(event.target.value)} /></label>
        <label className="min-w-0 text-sm">{t('chat.searchUntil')}<input type="date" className={field} value={until} min={since || undefined} onChange={event => setUntil(event.target.value)} /></label>
      </div>}
    </div>}
    {chips.some(chip => chip.label) && <div className="flex flex-wrap gap-2">
      {chips.map(({ label, clear }, index) => label && <button type="button" key={index} className="inline-flex min-h-10 max-w-full items-center gap-2 rounded-full bg-slate-100 px-3 text-sm"
        aria-label={t('chat.searchRemove', { label })} onClick={clear}><span className="truncate">{label}</span><X size={14} className="shrink-0" aria-hidden="true" /></button>)}
    </div>}
    {error ? <p role="alert" className="text-sm">{chatError(t, error)}</p> : !canSearch ? <p className="text-sm">{t('chat.searchEmpty')}</p> : (!page || more) ? <LoadingInline /> : null}
    {page?.messages.length === 0 && <p className="text-sm">{t('chat.noResults')} {chips.some(chip => chip.label) && t('chat.searchClearHint')}</p>}
    {page?.messages.map(message => <button key={message.id} type="button" className="block min-h-10 w-full rounded-lg bg-slate-50 p-3 text-left text-sm"
      onClick={() => open(message)}>
      <span className="block break-words font-semibold">{[message.sender_name, titles?.get(message.conversation_id)].filter(Boolean).join(' · ')}</span>
      <span className="block [overflow-wrap:anywhere]">{highlight(
        matches(message.body, terms).length ? message.body : messageText(t, message), terms, true,
      )}</span>
      {message.attachments?.filter(file => matches(file.file_name, terms).length > 0).map(file =>
        <span key={file.id} className="block [overflow-wrap:anywhere]">{highlight(file.file_name, terms)}</span>)}
      <time className="text-xs text-slate-600">{fmtDateTime(message.created_at)}</time>
    </button>)}
    {page?.nextBefore && <button type="button" className={actionButton} disabled={!!more}
      onClick={() => { setError(null); if (page.nextBefore) setMore({ request, before: page.nextBefore }); }}>{t('chat.searchMore')}</button>}
  </Modal>;
}
