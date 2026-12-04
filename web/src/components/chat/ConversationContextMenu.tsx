import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArchiveRestore, Bell, BellOff, ChevronRight, ExternalLink, MailCheck, MailOpen, Pin, PinOff } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatApi, chatError, type ChatConversation } from '../../services/chatApi.ts';
import { notifyChatStateChanged } from '../../chat/chatStateEvents.ts';
import { isMuted } from './chatModel.ts';

const item = 'flex min-h-10 w-full items-center gap-3 rounded-lg px-3 text-left text-sm hover:bg-slate-100 focus-visible:bg-slate-100 focus-visible:outline-none disabled:opacity-50';

/** Menu chuột phải của 1 hội thoại (kiểu Telegram): mở cửa sổ mới, ghim, tắt thông báo, đánh dấu đọc / chưa đọc, lưu trữ. */
export function ConversationContextMenu({ row, x, y, onClose }: { row: ChatConversation; x: number; y: number; onClose: () => void }) {
  const t = useT();
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y });
  const [muteOpen, setMuteOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const saved = row.kind === 'saved';
  const muted = isMuted(row);

  useLayoutEffect(() => {
    const el = menu.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPosition({ left: Math.max(8, Math.min(x, innerWidth - width - 8)), top: Math.max(8, Math.min(y, innerHeight - height - 8)) });
  }, [x, y, muteOpen, error]);
  useEffect(() => {
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const away = (event: Event) => { if (!menu.current?.contains(event.target as Node)) onClose(); };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      const items = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])];
      const index = items.indexOf(document.activeElement as HTMLElement);
      items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('contextmenu', away, true);
    document.addEventListener('keydown', key);
    window.addEventListener('blur', onClose);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('contextmenu', away, true);
      document.removeEventListener('keydown', key);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  const act = (data: Parameters<typeof chatApi.me>[1]) => {
    setBusy(true);
    setError(null);
    void chatApi.me(row.id, data).then(() => { notifyChatStateChanged(); onClose(); })
      .catch(failure => setError(failure)).finally(() => setBusy(false));
  };
  const mute = (hours: number | 'forever') => act({
    mutedUntil: hours === 'forever' ? '9999-12-31T00:00:00Z' : new Date(Date.now() + hours * 3600_000).toISOString(),
  });
  const openWindow = () => {
    const url = new URL(import.meta.env.BASE_URL, location.origin);
    url.searchParams.set('conv', row.id);
    window.open(url, '_blank', 'noopener');
    onClose();
  };

  return createPortal(<div ref={menu} role="menu" aria-label={t('chat.conversationMenu')} style={position}
    className="fixed z-[200] w-64 max-w-[calc(100vw-1rem)] rounded-xl border border-slate-200 bg-white p-1.5 text-slate-900 shadow-xl"
    onContextMenu={event => event.preventDefault()}>
    <button type="button" role="menuitem" className={item} onClick={openWindow}><ExternalLink size={17} aria-hidden="true" />{t('chat.openInNewWindow')}</button>
    <div className="my-1 h-px bg-slate-200" role="separator" />
    {!saved && <button type="button" role="menuitem" className={item} disabled={busy} onClick={() => act({ archived: !row.archived })}>
      {row.archived ? <ArchiveRestore size={17} aria-hidden="true" /> : <Archive size={17} aria-hidden="true" />}
      {t(row.archived ? 'chat.unarchiveConversation' : 'chat.archiveConversation')}
    </button>}
    {!saved && <button type="button" role="menuitem" className={item} disabled={busy} onClick={() => act({ pinned: !row.pinned })}>
      {row.pinned ? <PinOff size={17} aria-hidden="true" /> : <Pin size={17} aria-hidden="true" />}
      {t(row.pinned ? 'chat.unpinConversation' : 'chat.pinConversation')}
    </button>}
    {muted ? <button type="button" role="menuitem" className={item} disabled={busy} onClick={() => act({ mutedUntil: null })}>
      <Bell size={17} aria-hidden="true" />{t('chat.unmute')}
    </button> : <>
      <button type="button" role="menuitem" aria-haspopup="true" aria-expanded={muteOpen} className={item} disabled={busy} onClick={() => setMuteOpen(open => !open)}>
        <BellOff size={17} aria-hidden="true" /><span className="flex-1">{t('chat.mute')}</span>
        <ChevronRight size={16} aria-hidden="true" className={'transition-transform motion-reduce:transition-none ' + (muteOpen ? 'rotate-90' : '')} />
      </button>
      {muteOpen && <div className="ml-7 border-l border-slate-200 pl-1">
        {([[1, 'chat.muteOneHour'], [8, 'chat.muteEightHours'], [24, 'chat.muteDay'], ['forever', 'chat.muteForever']] as const).map(([hours, key]) =>
          <button key={key} type="button" role="menuitem" className={item + ' min-h-9'} disabled={busy} onClick={() => mute(hours)}>{t(key)}</button>)}
      </div>}
    </>}
    <button type="button" role="menuitem" className={item} disabled={busy} onClick={() => act({ markedUnread: !row.marked_unread })}>
      {row.marked_unread ? <MailCheck size={17} aria-hidden="true" /> : <MailOpen size={17} aria-hidden="true" />}
      {t(row.marked_unread ? 'chat.markRead' : 'chat.markUnread')}
    </button>
    {error != null && <p role="alert" className="px-3 py-2 text-xs text-rose-700">{chatError(t, error)}</p>}
  </div>, document.body);
}
