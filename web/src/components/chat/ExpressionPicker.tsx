import { createPortal } from 'react-dom';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatError, chatExpressionApi, chatMediaUrl, type ChatStickerPack } from '../../services/chatApi.ts';
import { prefersReducedMotion, usePreferences } from '../../services/preferenceStore.ts';
import { BottomSheet } from '../common/BottomSheet.tsx';
import { actionButton, field, iconButton } from './Composer.tsx';
import { EmojiPicker } from './EmojiPicker.tsx';

export function ExpressionPanel({ title, close, children, anchor, alignEnd }: {
  title: string; close: () => void; children: ReactNode; anchor: RefObject<HTMLElement | null>; alignEnd?: boolean;
}) {
  const t = useT();
  const [mobile, setMobile] = useState(() => !matchMedia('(min-width: 768px)').matches);
  const panel = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<CSSProperties>();
  useLayoutEffect(() => {
    if (mobile) return;
    const reposition = () => {
      const rect = anchor.current?.getBoundingClientRect();
      if (!rect) return;
      const viewport = document.documentElement.clientWidth;
      const rootRem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      const width = Math.min(27 * rootRem, viewport - 16);
      const above = rect.top - 8;
      const below = window.innerHeight - rect.bottom - 8;
      const openAbove = above >= below;
      setPosition({
        width,
        left: Math.min(viewport - width - 8, Math.max(8, alignEnd ? rect.right - width : rect.left)),
        ...(openAbove ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
        maxHeight: Math.min(Math.max(above, below), 28 * rootRem, window.innerHeight * 0.65),
      });
    };
    reposition();
    window.addEventListener('resize', reposition);
    document.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('resize', reposition);
      document.removeEventListener('scroll', reposition, true);
    };
  }, [anchor, mobile, alignEnd]);
  useEffect(() => {
    const query = matchMedia('(min-width: 768px)');
    const resize = () => setMobile(!query.matches);
    query.addEventListener('change', resize);
    return () => query.removeEventListener('change', resize);
  }, []);
  useEffect(() => {
    if (mobile) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (panel.current && !panel.current.contains(target) && !anchor.current?.contains(target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); close(); }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [anchor, close, mobile]);
  const body = (dismiss: () => void) => <div role="dialog" aria-modal={mobile || undefined} aria-label={title}
    className="flex min-h-0 max-h-[inherit] w-full flex-col bg-white text-slate-900">
    <header className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3">
      <h3 className="min-w-0 truncate text-sm font-bold sm:text-base">{title}</h3>
      <button type="button" className={iconButton} onClick={dismiss} aria-label={t('common.close')}><X size={18} /></button>
    </header>
    <div data-sheet-scroll className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2 sm:p-3">{children}</div>
  </div>;
  return mobile ? <BottomSheet onClose={close} panelClass="max-h-[min(28rem,65dvh)] overflow-hidden rounded-t-2xl bg-white pb-[env(safe-area-inset-bottom)]">
    {body}
  </BottomSheet> : createPortal(<div ref={panel} style={position}
    className="fixed z-[100] overflow-hidden rounded-xl border border-slate-200 shadow-xl">{body(close)}</div>, document.body);
}

function Stickers({ select }: { select: (id: string) => void }) {
  const t = useT();
  const [packs, setPacks] = useState<ChatStickerPack[]>([]);
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(true);
  const refresh = async () => setPacks(await chatExpressionApi.packs());
  useEffect(() => {
    void refresh().catch(setError).finally(() => setBusy(false));
  }, []);
  const toggle = async (pack: ChatStickerPack) => {
    setBusy(true);
    setError(undefined);
    try { await chatExpressionApi.myPack(pack.id, !pack.mine); await refresh(); }
    catch (error) { setError(error); }
    finally { setBusy(false); }
  };
  return <div className="space-y-2">
    {busy && <p role="status" className="text-sm">{t('chat.loading')}</p>}
    {error != null && <p role="alert" className="text-sm text-rose-700">{chatError(t, error)}</p>}
    {!busy && !packs.length && error == null && <p className="text-sm text-slate-600">{t('chat.expressionEmpty')}</p>}
    {packs.map(pack => <section key={pack.id} className="rounded-lg border border-slate-200 p-2">
      <header className="flex items-center gap-2">
        {pack.cover && <img src={chatMediaUrl(pack.cover)} alt="" className="size-10 shrink-0 object-contain" loading="lazy" />}
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]"><h3 className="text-sm font-semibold">{pack.title}</h3>
          {pack.description && <p className="text-xs text-slate-600">{pack.description}</p>}</div>
        <button type="button" disabled={busy} className={actionButton} onClick={() => void toggle(pack)}>
          {t(pack.mine ? 'chat.removePack' : 'chat.addPack')}
        </button>
      </header>
      {pack.mine && <div className="grid grid-cols-4 gap-1 sm:grid-cols-5">
        {pack.stickers.map(item => <button type="button" key={item.id} className="min-h-10 rounded-lg p-1 hover:bg-slate-100"
          title={item.emoji} aria-label={t('chat.sendSticker', { emoji: item.emoji })} onClick={() => select(item.id)}>
          <img src={chatMediaUrl(item.url)} alt={item.emoji} loading="lazy" className="aspect-square w-full object-contain" />
        </button>)}
      </div>}
    </section>)}
  </div>;
}

function Gifs({ upload, select }: { upload: (file: File) => void; select: (token: string) => void }) {
  const t = useT();
  usePreferences();
  const reduced = prefersReducedMotion();
  const [enabled, setEnabled] = useState(false);
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState('');
  const [page, setPage] = useState<Awaited<ReturnType<typeof chatExpressionApi.gifs>>>({ results: [], next: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    let active = true;
    void chatExpressionApi.settings().then(value => { if (active) setEnabled(value.gif_search_available); })
      .catch(error => { if (active) setError(error); });
    return () => { active = false; controller.current?.abort(); };
  }, []);
  const search = async (value: string, pos = '') => {
    if (!value.trim()) return;
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setBusy(true);
    setError(undefined);
    if (!pos) { setPage({ results: [], next: '' }); setSearched(value); }
    try {
      const result = await chatExpressionApi.gifs(value, pos, request.signal);
      if (!request.signal.aborted) setPage(old => ({ ...result, results: pos ? [...old.results, ...result.results] : result.results }));
    } catch (error) {
      if (!request.signal.aborted) {
        setError(error);
        if ((error as { status?: number }).status === 403) { setEnabled(false); setPage({ results: [], next: '' }); }
      }
    } finally { if (!request.signal.aborted) setBusy(false); }
  };
  return <div className="space-y-2">
    <label className={actionButton + ' relative inline-flex cursor-pointer items-center focus-within:ring-2'}>
      {t('chat.gifUpload')}
      <input type="file" className="absolute inset-0 w-full cursor-pointer opacity-0" accept="image/gif,video/mp4,.gif,.mp4"
        aria-label={t('chat.gifUpload')} onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (!file) return;
          if (!file.size || file.size > 8 * 1024 * 1024) { setError(new Error('CHAT_INVALID')); return; }
          upload(file);
        }} />
    </label>
    <p className="text-xs text-slate-600">{t('chat.gifUploadLimit')}</p>
    {enabled && <div className="flex min-w-0 gap-1">
      <input className={field} type="search" value={query} maxLength={120} placeholder={t('chat.gifSearch')} aria-label={t('chat.gifSearch')}
        onChange={event => setQuery(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void search(query); }
        }} />
      <button type="button" className={actionButton + ' shrink-0'} disabled={!query.trim() || busy} onClick={() => void search(query)}>
        {t('chat.findExpressions')}
      </button>
    </div>}
    {busy && <p role="status" className="text-sm">{t('chat.loading')}</p>}
    {error != null && <p role="alert" className="text-sm text-rose-700">{chatError(t, error)}</p>}
    {!busy && !page.results.length && searched && error == null && <p className="text-sm text-slate-600">{t('chat.expressionEmpty')}</p>}
    <div className="grid grid-cols-3 gap-1">
      {page.results.map((gif, index) => <button type="button" key={gif.token + index} className="min-h-10 min-w-0 rounded-lg border border-slate-200 p-1 text-xs hover:bg-slate-100 [overflow-wrap:anywhere]"
        aria-label={gif.title || t('chat.gif')} onClick={() => select(gif.token)}>
        {reduced ? gif.title || t('chat.gif') : <img alt={gif.title || t('chat.gif')} className="aspect-square w-full rounded object-contain"
          loading="lazy" src={chatMediaUrl(gif.preview)} />}
      </button>)}
    </div>
    {page.next && <button type="button" disabled={busy} className={actionButton} onClick={() => void search(searched, page.next)}>{t('chat.moreExpressions')}</button>}
  </div>;
}

const tabs = ['emoji', 'sticker', 'gif'] as const;
export function ExpressionPicker({ close, emoji, sticker, gif, uploadGif, anchor }: {
  anchor: RefObject<HTMLElement | null>; close: () => void; emoji: (value: string) => void; sticker: (id: string) => void; gif: (token: string) => void;
  uploadGif: (file: File) => void;
}) {
  const t = useT();
  const [tab, setTab] = useState<typeof tabs[number]>('emoji');
  return <ExpressionPanel title={t('chat.expressionPicker')} close={close} anchor={anchor}>
    <div className="mb-2 flex flex-wrap gap-1" aria-label={t('chat.expressionPicker')}>
      {tabs.map(key => <button key={key} type="button" aria-pressed={key === tab} className={'min-h-10 rounded-lg border border-slate-300 px-3 text-xs font-semibold hover:bg-slate-100' + (key === tab ? ' bg-slate-100' : '')}
        onClick={() => setTab(key)}>{t(`chat.${key}`)}</button>)}
    </div>
    {tab === 'emoji' && <EmojiPicker select={emoji} />}
    {tab === 'sticker' && <Stickers select={sticker} />}
    {tab === 'gif' && <Gifs upload={uploadGif} select={gif} />}
  </ExpressionPanel>;
}
