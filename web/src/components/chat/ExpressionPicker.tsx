import { LoadingInline } from './ChatLoading.tsx';
import { createPortal } from 'react-dom';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatError, chatExpressionApi, chatMediaUrl, type ChatStickerPack } from '../../services/chatApi.ts';
import { useReducedMotion } from '../../services/preferenceStore.ts';
import { BottomSheet, SheetHandle } from '../common/BottomSheet.tsx';
import { useTransitionDirection } from '../../utils/chatTransitions.ts';
import { actionButton, field, iconButton } from './Composer.tsx';
import { EmojiPicker } from './EmojiPicker.tsx';

export function ExpressionPanel({ title, close, children, anchor, bar, alignEnd, compact = false, widthRem = 27, floating = false, dismissOnScroll = false, zClass = 'z-[100]', arrow = false }: {
  title: string; close: () => void; children: ReactNode; anchor: RefObject<HTMLElement | null>;
  bar?: RefObject<HTMLElement | null>; alignEnd?: boolean; compact?: boolean; widthRem?: number; floating?: boolean; dismissOnScroll?: boolean; zClass?: string; arrow?: boolean;
}) {
  const t = useT();
  const [mobile, setMobile] = useState(() => !matchMedia('(min-width: 768px)').matches);
  const panel = useRef<HTMLDivElement>(null);
  const dismiss = useRef(close);
  dismiss.current = close;
  const [aboveAnchor, setAboveAnchor] = useState(false);
  const [position, setPosition] = useState<CSSProperties>();
  useLayoutEffect(() => {
    const button = anchor.current;
    const frame = button?.closest('[data-chat-pane]');
    const toolbar = bar?.current ?? button;
    const composer = frame?.querySelector<HTMLElement>('[data-chat-composer]');
    if (!button || !toolbar) return;
    const reposition = () => {
      if (!button.isConnected) { dismiss.current(); return; }
      const rect = button.getBoundingClientRect();
      const bounds = frame?.getBoundingClientRect() ?? document.documentElement.getBoundingClientRect();
      const viewport = window.visualViewport;
      const top = Math.max(bounds.top, viewport?.offsetTop ?? 0);
      const bottom = Math.min(bounds.bottom, viewport ? viewport.offsetTop + viewport.height : window.innerHeight);
      const leftEdge = Math.max(0, bounds.left) + 8;
      const rightEdge = Math.min(document.documentElement.clientWidth, bounds.right) - 8;
      const rail = toolbar.getBoundingClientRect();
      const railTop = mobile && !floating ? (composer?.offsetWidth ? composer.getBoundingClientRect().top : bottom) : rail.top;
      const width = mobile && !floating ? rightEdge - leftEdge : Math.min(widthRem * parseFloat(getComputedStyle(document.documentElement).fontSize), rightEdge - leftEdge);
      const above = Math.max(0, railTop - top - 16);
      const below = Math.max(0, bottom - rail.bottom - 16);
      const cap = Math.max(0, (bottom - top) * 0.6);
      const openAbove = floating ? above >= (panel.current?.offsetHeight || 200) || above >= below : mobile || above >= cap || above >= below;
      setAboveAnchor(openAbove);
      setPosition({
        width,
        left: mobile && !floating ? leftEdge : Math.min(rightEdge - width, Math.max(leftEdge, alignEnd ? rect.right - width : rect.left)),
        ...(openAbove ? { bottom: window.innerHeight - Math.min(railTop, bottom) + 8 } : { top: Math.max(rail.bottom, top) + 8 }),
        maxHeight: Math.min(openAbove ? above : below, cap),
      });
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    if (panel.current) observer.observe(panel.current);
    for (const element of new Set([button, frame, toolbar, composer])) if (element) observer.observe(element);
    window.addEventListener('resize', reposition);
    const scroll = (event: Event) => {
      if (dismissOnScroll && !panel.current?.contains(event.target as Node)) dismiss.current();
      else reposition();
    };
    document.addEventListener('scroll', scroll, true);
    window.visualViewport?.addEventListener('resize', reposition);
    window.visualViewport?.addEventListener('scroll', reposition);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', reposition);
      document.removeEventListener('scroll', scroll, true);
      window.visualViewport?.removeEventListener('resize', reposition);
      window.visualViewport?.removeEventListener('scroll', reposition);
    };
  }, [anchor, bar, mobile, alignEnd, widthRem, floating, dismissOnScroll]);
  useEffect(() => {
    const query = matchMedia('(min-width: 768px)');
    const resize = () => setMobile(!query.matches);
    query.addEventListener('change', resize);
    return () => query.removeEventListener('change', resize);
  }, []);
  useEffect(() => {
    if (mobile && !floating) return;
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
  }, [anchor, close, mobile, floating]);
  const contents = <div role="dialog" aria-label={title} className="flex max-h-[inherit] min-h-0 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white text-slate-900 shadow-xl">
    {mobile && !floating && <SheetHandle />}
    {!compact && <header className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3">
      <h3 className="min-w-0 truncate text-sm font-bold sm:text-base">{title}</h3>
      <button type="button" className={iconButton} onClick={close} aria-label={t('common.close')}><X size={18} /></button>
    </header>}
    <div data-sheet-scroll className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2 sm:p-3">{children}</div>
  </div>;
  if (!position) return null;
  if (mobile && !floating) return <BottomSheet onClose={close} anchored={position} panelClass="max-h-[inherit]">{contents}</BottomSheet>;
  return createPortal(<div ref={panel} style={position} className={'hl-anchored-popover fixed ' + zClass}>
    {arrow && <span aria-hidden="true" className={'pointer-events-none absolute size-2 rotate-45 border-slate-200 bg-white '
      + (aboveAnchor ? '-bottom-1 border-b border-r ' : '-top-1 border-l border-t ')
      + (alignEnd ? 'right-5' : 'left-5')} />}
    {contents}</div>, document.body);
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
    {busy && <LoadingInline />}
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
        {pack.stickers.map(item => <button type="button" key={item.id} className="min-h-[44px] rounded-lg p-1 hover:bg-slate-100"
          title={item.emoji} aria-label={t('chat.sendSticker', { emoji: item.emoji })} onClick={() => select(item.id)}>
          <img src={chatMediaUrl(item.url)} alt={item.emoji} loading="lazy" className="aspect-square w-full object-contain" />
        </button>)}
      </div>}
    </section>)}
  </div>;
}

function Gifs({ upload, select }: { upload: (file: File) => void; select: (token: string) => void }) {
  const t = useT();
  const reduced = useReducedMotion();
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
    {busy && <LoadingInline />}
    {error != null && <p role="alert" className="text-sm text-rose-700">{chatError(t, error)}</p>}
    {!busy && !page.results.length && searched && error == null && <p className="text-sm text-slate-600">{t('chat.expressionEmpty')}</p>}
    <div className="grid grid-cols-3 gap-1">
      {page.results.map((gif, index) => <button type="button" key={gif.token + index} className="min-h-[44px] min-w-0 rounded-lg border border-slate-200 p-1 text-xs hover:bg-slate-100 [overflow-wrap:anywhere]"
        aria-label={gif.title || t('chat.gif')} onClick={() => select(gif.token)}>
        {reduced ? gif.title || t('chat.gif') : <img alt={gif.title || t('chat.gif')} className="aspect-square w-full rounded object-contain"
          loading="lazy" src={chatMediaUrl(gif.preview)} />}
      </button>)}
    </div>
    {page.next && <button type="button" disabled={busy} className={actionButton} onClick={() => void search(searched, page.next)}>{t('chat.moreExpressions')}</button>}
  </div>;
}

const tabs = ['emoji', 'sticker', 'gif'] as const;
export function ExpressionPicker({ close, emoji, sticker, gif, uploadGif, anchor, bar }: {
  bar: RefObject<HTMLElement | null>; anchor: RefObject<HTMLElement | null>; close: () => void; emoji: (value: string) => void; sticker: (id: string) => void; gif: (token: string) => void;
  uploadGif: (file: File) => void;
}) {
  const t = useT();
  const [tab, setTab] = useState<typeof tabs[number]>('emoji');
  const content = useTransitionDirection(tabs.indexOf(tab), 12);
  return <ExpressionPanel title={t('chat.expressionPicker')} close={close} anchor={anchor} bar={bar}>
    <div className="mb-2 flex flex-wrap gap-1" aria-label={t('chat.expressionPicker')}>
      {tabs.map(key => <button key={key} type="button" aria-pressed={key === tab} className={'min-h-[44px] rounded-lg border border-slate-300 px-3 text-xs font-semibold hover:bg-slate-100' + (key === tab ? ' bg-slate-100' : '')}
        onClick={() => setTab(key)}>{t(`chat.${key}`)}</button>)}
    </div>
    <div ref={content}>
      {tab === 'emoji' && <EmojiPicker select={emoji} />}
      {tab === 'sticker' && <Stickers select={sticker} />}
      {tab === 'gif' && <Gifs upload={uploadGif} select={gif} />}
    </div>
  </ExpressionPanel>;
}
