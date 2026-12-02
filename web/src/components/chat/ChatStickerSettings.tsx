import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Ellipsis, ImagePlus, X } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatError, chatExpressionApi, chatMediaUrl, type ChatSticker, type ChatStickerPack } from '../../services/chatApi.ts';
import { BottomSheet } from '../common/BottomSheet.tsx';
import { showConfirm } from '../common/dialogs.tsx';
import { actionButton, field, iconButton } from './Composer.tsx';

const types = 'image/png,image/webp,.png,.webp';
const formValues = (event: FormEvent<HTMLFormElement>) => {
  event.preventDefault();
  return new FormData(event.currentTarget);
};
const validFile = (value: FormDataEntryValue | null): value is File =>
  value instanceof File && value.size > 0 && value.size <= 512 * 1024;

function StickerEditor({ item, close, save, remove }: {
  item: ChatSticker; close: () => void; save: (data: { emoji: string; sort: number }) => void; remove: () => void;
}) {
  const t = useT();
  const formId = useId();
  const title = t('chat.editSticker', { emoji: item.emoji });
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector('button')?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  return createPortal(<div ref={dialog}
    className="fixed inset-0 z-[120] flex items-stretch justify-center bg-slate-950/70 sm:items-center sm:p-4"
    role="dialog" aria-modal="true" aria-label={title}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); close(); }
      if (event.key !== 'Tab') return;
      const controls = dialog.current?.querySelectorAll<HTMLElement>('button,input');
      const first = controls?.[0];
      const last = controls?.[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }}>
    <div className="relative flex h-[100dvh] w-full max-w-md flex-col overflow-hidden bg-white text-slate-900 shadow-2xl sm:h-auto sm:max-h-[94vh] sm:rounded-2xl">
      <header className="flex shrink-0 items-center gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2.5 pt-[max(0.625rem,env(safe-area-inset-top))] sm:px-5">
        <div className="min-w-0 flex-1"><h3 className="truncate text-sm font-bold sm:text-base">{title}</h3></div>
        <button type="button" className={iconButton} onClick={close} aria-label={t('common.close')}><X size={18} /></button>
      </header>
      <form id={formId} className="grid min-h-0 flex-1 grid-cols-1 content-start gap-2 overflow-y-auto overscroll-contain p-3 sm:grid-cols-2 sm:p-5"
        onSubmit={event => {
          const values = formValues(event);
          save({ emoji: String(values.get('emoji')).trim(), sort: Number(values.get('sort')) });
        }}>
        <label className="min-w-0 text-sm">{t('chat.emoji')}
          <input name="emoji" className={field} defaultValue={item.emoji} required maxLength={32} />
        </label>
        <label className="min-w-0 text-sm">{t('chat.stickerOrder')}
          <input type="number" name="sort" className={field} defaultValue={item.sort} min={0} max={2147483647} step={1} required />
        </label>
      </form>
      <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-slate-200 bg-slate-50 px-3 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] sm:px-5">
        <button type="button" className={actionButton + ' text-rose-700'} onClick={remove}>{t('chat.deleteSticker')}</button>
        <button type="submit" form={formId} className={actionButton}>{t('common.save')}</button>
      </footer>
    </div>
  </div>, document.body);
}

export function ChatStickerSettings() {
  const t = useT();
  const [packs, setPacks] = useState<ChatStickerPack[]>([]);
  const [selection, setSelection] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<unknown>();
  const [saved, setSaved] = useState(false);
  const [item, setItem] = useState<ChatSticker | null>(null);
  const [packMenu, setPackMenu] = useState(false);
  const refresh = async () => setPacks(await chatExpressionApi.packs(true));

  useEffect(() => { void refresh().catch(setError).finally(() => setBusy(false)); }, []);
  const run = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try { await operation(); await refresh(); setSaved(true); }
    catch (error) { setError(error); }
    finally { setBusy(false); }
  };
  const pack = packs.find(entry => entry.id === selection);
  return <div className="space-y-3">
    <label className="block text-sm">{t('chat.stickerPacks')}
      <select className={field} value={selection} onChange={event => setSelection(event.target.value)}>
        <option value="">{t('chat.newStickerPack')}</option>
        {packs.map(pack => <option key={pack.id} value={pack.id}>{pack.title}</option>)}
      </select>
    </label>
    {error != null && <p role="alert" className="text-sm text-rose-700">{chatError(t, error)}</p>}
    {saved && <p role="status" className="text-sm text-emerald-700">{t('chat.settingsSaved')}</p>}
    <form key={pack?.id ?? 'new'} className="grid grid-cols-1 gap-2 sm:grid-cols-2" onSubmit={event => {
      const values = formValues(event);
      void run(async () => {
        const result = await chatExpressionApi.savePack({ title: values.get('title'), description: values.get('description'),
          active: values.has('active') }, pack?.id);
        setSelection(result.id);
      });
    }}>
      <label className="min-w-0 text-sm">{t('chat.stickerPackTitle')}
        <input name="title" className={field} required maxLength={120} defaultValue={pack?.title} />
      </label>
      <label className="min-w-0 text-sm">{t('chat.stickerPackDescription')}
        <input name="description" className={field} maxLength={512} defaultValue={pack?.description} />
      </label>
      <label className="flex min-h-10 items-center gap-2 text-sm">
        <input name="active" type="checkbox" defaultChecked={pack?.active ?? true} />{t('chat.stickerPackActive')}
      </label>
      <div className="flex flex-wrap items-center gap-2 sm:justify-end">
        <button className={actionButton} disabled={busy}>{t('common.save')}</button>
        {pack && <button type="button" className={iconButton} aria-label={t('chat.actions')} disabled={busy}
          onClick={() => setPackMenu(true)}><Ellipsis size={19} /></button>}
      </div>
    </form>
    {pack && <section className="space-y-2 border-t border-slate-200 pt-2">
      <div className="flex flex-wrap items-center gap-2">
        {pack.cover && <img src={chatMediaUrl(pack.cover)} alt={t('chat.stickerCover')} className="size-12 object-contain" />}
        <label className={actionButton + ' relative inline-flex cursor-pointer items-center gap-2 focus-within:ring-2'}>
          <ImagePlus size={16} />{t('chat.stickerCover')}
          <input type="file" aria-label={t('chat.stickerCover')} accept={types} disabled={busy}
            className="absolute inset-0 w-full cursor-pointer opacity-0" onChange={event => {
              const file = event.currentTarget.files?.[0] ?? null;
              event.currentTarget.value = '';
              if (!file) return;
              if (!validFile(file)) { setError(new Error('CHAT_INVALID')); return; }
              void run(() => chatExpressionApi.uploadSticker(pack.id, file));
            }} />
        </label>
      </div>
      <form key={'upload-' + pack.id} className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[1fr_7rem_auto]" onSubmit={event => {
        const form = event.currentTarget;
        const values = formValues(event);
        const file = values.get('file');
        if (!validFile(file)) { setError(new Error('CHAT_INVALID')); return; }
        void run(async () => { await chatExpressionApi.uploadSticker(pack.id, file, String(values.get('emoji')).trim()); form.reset(); });
      }}>
        <label className="min-w-0 text-sm">{t('chat.sticker')}
          <input type="file" name="file" accept={types} className={field} required disabled={busy || pack.stickers.length >= 120} />
        </label>
        <label className="min-w-0 text-sm">{t('chat.emoji')}
          <input name="emoji" className={field} required maxLength={32} />
        </label>
        <button className={actionButton} disabled={busy || pack.stickers.length >= 120}>{t('chat.stickerUpload')}</button>
      </form>
      <p className="text-xs text-slate-600">{t('chat.stickerLimits', { n: pack.stickers.length })}</p>
      <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
        {pack.stickers.map(sticker => <button type="button" key={sticker.id} className="min-h-10 min-w-0 rounded-lg border border-slate-200 p-1 hover:bg-slate-100"
          aria-label={t('chat.editSticker', { emoji: sticker.emoji })} disabled={busy} onClick={() => setItem(sticker)}>
          <img src={chatMediaUrl(sticker.url)} alt={sticker.emoji} loading="lazy" className="aspect-square w-full object-contain" />
          <span className="block truncate text-xs">{sticker.emoji} · {sticker.sort}</span>
        </button>)}
      </div>
    </section>}
    {pack && packMenu && <BottomSheet desktop="center" zClass="z-[120]" onClose={() => setPackMenu(false)}
      panelClass="rounded-t-2xl bg-white pb-[env(safe-area-inset-bottom)] md:w-[min(24rem,95vw)] md:rounded-2xl">
      <div className="grid gap-2 p-3">
        <button type="button" className={actionButton + ' text-rose-700'} onClick={() => {
          setPackMenu(false);
          void (async () => {
            if (await showConfirm(t('chat.confirmDeletePack'))) await run(async () => {
              await chatExpressionApi.deletePack(pack.id); setSelection('');
            });
          })();
        }}>{t('chat.deleteStickerPack')}</button>
        <button type="button" className={actionButton} onClick={() => setPackMenu(false)}>{t('common.close')}</button>
      </div>
    </BottomSheet>}
    {item && <StickerEditor item={item} close={() => setItem(null)} save={values => {
      setItem(null);
      void run(() => chatExpressionApi.updateSticker(item.id, values));
    }} remove={() => {
      setItem(null);
      void (async () => {
        if (await showConfirm(t('chat.confirmDeleteSticker'))) await run(() => chatExpressionApi.updateSticker(item.id));
      })();
    }} />}
  </div>;
}
