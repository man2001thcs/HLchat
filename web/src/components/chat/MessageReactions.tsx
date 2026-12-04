import { LoadingInline } from './ChatLoading.tsx';
import { useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatError, chatExpressionApi, chatMediaUrl, type ChatReaction } from '../../services/chatApi.ts';
import { Modal } from './ChatModal.tsx';
import { iconButton } from './Composer.tsx';

const quick = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

export function ReactionShortcuts({ react, more }: { react: (emoji: string) => void; more: () => void }) {
  const t = useT();
  return <div className="flex flex-wrap gap-0.5" aria-label={t('chat.reactions')}>
    {quick.map(emoji => <button key={emoji} type="button" className={iconButton + ' text-base'}
      aria-label={t('chat.reactWith', { emoji })} onClick={() => react(emoji)}>{emoji}</button>)}
    <button type="button" className={iconButton} onClick={more} title={t('chat.moreExpressions')} aria-label={t('chat.moreExpressions')}>
      <Plus size={17} />
    </button>
  </div>;
}

function Chip({ value, toggle, people }: { value: ChatReaction; toggle: () => void; people: () => void }) {
  const t = useT();
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | undefined>(undefined);
  const held = useRef(false);
  const cancel = () => { clearTimeout(press.current?.timer); press.current = undefined; };
  useEffect(() => cancel, []);
  return <button type="button" aria-pressed={value.mine} aria-label={t('chat.reactWith', { emoji: value.emoji }) + ' · ' + value.count}
    title={t('chat.reactionPeople')} className={'min-h-10 rounded-full border px-2 text-xs text-slate-800 '
      + (value.mine ? 'border-sky-500 bg-sky-50' : 'border-slate-200 bg-white hover:bg-slate-100')}
    onPointerDown={event => {
      held.current = false;
      if (event.button !== 0) return;
      cancel();
      press.current = { x: event.clientX, y: event.clientY,
        timer: setTimeout(() => { held.current = true; people(); }, 520) };
    }}
    onPointerMove={event => {
      if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 8) cancel();
    }}
    onPointerCancel={cancel} onPointerUp={cancel} onPointerLeave={cancel}
    onContextMenu={event => { event.preventDefault(); cancel(); if (!held.current) people(); held.current = true; }}
    onKeyDown={event => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) { event.preventDefault(); people(); }
      else held.current = false;
    }}
    onClick={() => { if (!held.current) toggle(); held.current = false; }}>
    {value.emoji} <span className="tabular-nums">{value.count}</span>
  </button>;
}

export function ReactionChips({ id, values, react }: { id: string; values: ChatReaction[]; react: (emoji: string) => void }) {
  const t = useT();
  const [view, setView] = useState('');
  const [people, setPeople] = useState<Awaited<ReturnType<typeof chatExpressionApi.people>>>();
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    if (!view) return;
    let active = true;
    void chatExpressionApi.people(id, view)
      .then(rows => { if (active) setPeople(rows); })
      .catch(error => { if (active) setError(error); });
    return () => { active = false; };
  }, [id, view]);
  return <>
    <div className="mt-1 flex flex-wrap gap-1" aria-label={t('chat.reactions')}>
      {values.map(value => <Chip key={value.emoji} value={value} toggle={() => react(value.emoji)}
        people={() => { setPeople(undefined); setError(undefined); setView(value.emoji); }} />)}
    </div>
    {view && <Modal title={t('chat.reactionPeople') + ' ' + view} onClose={() => setView('')}>
      {error != null ? <p role="alert" className="text-sm text-rose-700">{chatError(t, error)}</p>
        : people ? <ul className="space-y-1 text-sm">
          {people.map(person => <li key={person.id} className="rounded-lg bg-slate-50 p-2 [overflow-wrap:anywhere]">{person.name}</li>)}
          {!people.length && <li>{t('chat.expressionEmpty')}</li>}
        </ul> : <LoadingInline />}
    </Modal>}
  </>;
}

export function StickerImage({ id, emoji }: { id: string; emoji: string }) {
  const [image, setImage] = useState('');
  const [retry, setRetry] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void chatExpressionApi.sticker(id, controller.signal)
      .then(({ link }) => { if (!controller.signal.aborted) setImage(chatMediaUrl(link)); }).catch(() => {});
    return () => controller.abort();
  }, [id, retry]);
  return image ? <img src={image} alt={emoji} className="size-32 max-w-full object-contain"
    onError={() => { setImage(''); setRetry(true); }} />
    : <span className="grid size-32 max-w-full place-items-center text-xl">{emoji}</span>;
}
