import { useEffect, useState } from 'react';
import { useT } from '../../i18n/index.ts';
import { chatApi, chatError, type ChatMessage } from '../../services/chatApi.ts';
import { fmtDateTime } from '../../utils/localeDate.ts';
import { Modal } from './ChatModal.tsx';
import { messageText } from './chatModel.ts';
import { actionButton, field } from './Composer.tsx';

export function MessageSearch({ query = '', conv, titles, open, onClose }: {
  query?: string; conv?: string; titles?: Map<string, string | null>;
  open: (message: ChatMessage) => void; onClose: () => void;
}) {
  const t = useT();
  const [value, setValue] = useState(query);
  const [archive, setArchive] = useState(false);
  const [request, setRequest] = useState(query.trim() ? { q: query.trim(), archive: false } : null);
  const [results, setResults] = useState<ChatMessage[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    chatApi.search(request.q, request.archive, conv, controller.signal)
      .then(response => { if (!controller.signal.aborted) setResults(response.messages); })
      .catch(failure => { if (!controller.signal.aborted) setError(failure); });
    return () => controller.abort();
  }, [request, conv]);

  return <Modal title={t('chat.searchMessages')} onClose={onClose}>
    <form className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]" onSubmit={event => {
      event.preventDefault();
      if (value.trim()) {
        setResults(null);
        setError(null);
        setRequest({ q: value.trim(), archive });
      }
    }}>
      <input value={value} maxLength={200} className={field} onChange={event => setValue(event.target.value)} aria-label={t('chat.searchMessages')} placeholder={t('chat.searchMessages')} />
      <button className={actionButton} disabled={!value.trim()}>{t('chat.search')}</button>
      <label className="flex min-h-10 items-center gap-2 text-sm"><input type="checkbox" checked={archive} onChange={event => setArchive(event.target.checked)} />{t('chat.searchArchive')}</label>
    </form>
    {error ? <p role="alert" className="text-sm">{chatError(t, error)}</p> : request && !results ? <p className="text-sm">{t('chat.loading')}</p> : null}
    {results?.length === 0 && <p className="text-sm">{t('chat.noResults')}</p>}
    {results?.map(message => <button key={message.id} type="button" className="block min-h-10 w-full rounded-lg bg-slate-50 p-3 text-left text-sm"
      onClick={() => open(message)}>
      <span className="block truncate font-semibold">{titles?.get(message.conversation_id) ?? message.sender_name}</span>
      <span className="block line-clamp-2 [overflow-wrap:anywhere]">{messageText(t, message)}</span>
      <time className="text-xs text-slate-600">{fmtDateTime(message.created_at)}</time>
    </button>)}
  </Modal>;
}
