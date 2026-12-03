import { useEffect, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import type { ChatMessage } from '../../services/chatApi.ts';
import { iconButton } from './Composer.tsx';

export function EditMessageComposer({ message, cancel, save }: {
  message: ChatMessage; cancel: () => void; save: (body: string) => void;
}) {
  const t = useT();
  const [body, setBody] = useState(message.body);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const textarea = input.current;
    textarea?.focus();
    textarea?.setSelectionRange(textarea.value.length, textarea.value.length);
  }, []);
  const tooLong = Array.from(body).length > 4000;
  const submit = () => {
    if (!tooLong && body.trim() && body !== message.body) save(body);
  };

  return <form className="shrink-0 bg-slate-50 px-2 pt-1 pb-[max(0.625rem,env(safe-area-inset-bottom))] sm:px-4"
    onSubmit={event => { event.preventDefault(); submit(); }}>
    <div className="rounded-xl border border-slate-200 bg-white p-2 shadow-sm">
      <div className="flex items-center gap-2 rounded-lg bg-slate-100 pl-2 text-xs">
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{t('chat.edit')}</p>
          <p className="truncate text-slate-600">{message.body}</p>
        </div>
        <button type="button" className={iconButton} aria-label={t('common.cancel')} onClick={cancel}><X size={17} /></button>
      </div>
      <div className="mt-1 flex items-end gap-1">
        <textarea ref={input} rows={1} value={body} onChange={event => setBody(event.target.value)}
          className="min-h-10 w-full min-w-0 max-h-32 resize-none rounded-lg bg-transparent px-2 py-2.5 text-sm [field-sizing:content]"
          aria-label={t('chat.edit')} aria-invalid={tooLong} onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape') cancel();
            if (event.key === 'Enter' && !event.shiftKey && matchMedia('(min-width: 768px)').matches) {
              event.preventDefault();
              submit();
            }
          }} />
        <button type="submit" className={iconButton + ' chat-chrome-fill text-white disabled:opacity-50'}
          aria-label={t('common.save')} title={t('common.save')} disabled={tooLong || !body.trim() || body === message.body}><Check size={18} /></button>
      </div>
      {tooLong && <p className="px-2 text-xs text-rose-800" role="alert">{t('chat.invalid')}</p>}
    </div>
  </form>;
}
