import { EmojiPicker } from './EmojiPicker.tsx';
import { prepareSticker, stickerTypes } from './stickerImage.ts';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Ellipsis, ImagePlus, X } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatError, chatExpressionApi, chatMediaUrl, type ChatSticker, type ChatStickerPack } from '../../services/chatApi.ts';
import { BottomSheet } from '../common/BottomSheet.tsx';
import { showConfirm } from '../common/dialogs.tsx';
import { actionButton, field, iconButton } from './Composer.tsx';

const formValues = (event: FormEvent<HTMLFormElement>) => {
  event.preventDefault();
  return new FormData(event.currentTarget);
};

function StickerEmoji({ value, change }: { value: string; change: (value: string) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  return <div className="min-w-0">
    <button ref={anchor} type="button" className={actionButton + ' text-xl'} aria-label={t('chat.emoji')}
      aria-expanded={open} onClick={() => setOpen(!open)}>{value || '☺'}</button>
    {open && <div className="mt-1 min-w-0 rounded-lg border border-slate-200 p-2" onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); anchor.current?.focus(); }
    }}>
      <EmojiPicker maxBytes={64} select={emoji => { change(emoji); setOpen(false); anchor.current?.focus(); }} />
    </div>}
  </div>;
}

function StickerPreview({ file }: { file: File }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const next = URL.createObjectURL(file);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [file]);
  return url && <img src={url} alt="" className="size-12 shrink-0 object-contain" />;
}

type StickerDraft = { id: number; file: File; emoji: string; error?: string };

function StickerUpload({ pack, busy, refresh }: { pack: ChatStickerPack; busy: boolean; refresh: () => Promise<void> }) {
  const t = useT();
  const [drafts, setDrafts] = useState<StickerDraft[]>([]);
  const [pending, setPending] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const nextId = useRef(0);
  const remaining = 120 - pack.stickers.length;
  const pick = async (files: File[]) => {
    if (pending || busy || !files.length) return;
    setPending(true);
    const errors: string[] = [];
    const room = Math.max(0, remaining - drafts.length);
    if (files.length > room) errors.push(t('chat.stickerPackFull'));
    const prepared: StickerDraft[] = [];
    for (const file of files.slice(0, room)) {
      try {
        prepared.push({ id: nextId.current++, file: await prepareSticker(file), emoji: '👍' });
      } catch (error) {
        errors.push(file.name + ' · ' + t(error instanceof Error && error.message === 'size' ? 'chat.stickerImageSize' : 'chat.stickerImageFormat'));
      }
    }
    setDrafts(previous => [...previous, ...prepared]);
    setErrors(errors);
    setPending(false);
  };
  return <form className="space-y-2" onSubmit={async event => {
    event.preventDefault();
    if (pending || busy) return;
    setPending(true);
    const failed: StickerDraft[] = [];
    try {
      for (const draft of drafts) {
        if (!draft.emoji) { failed.push({ ...draft, error: t('chat.stickerEmojiRequired') }); continue; }
        try { await chatExpressionApi.uploadSticker(pack.id, draft.file, draft.emoji); }
        catch (error) {
          failed.push({ ...draft, error: error instanceof Error && error.message === 'CHAT_INVALID' ? t('chat.stickerImageRejected') : chatError(t, error) });
        }
      }
      setDrafts(failed);
      await refresh();
    } catch (error) {
      setErrors([chatError(t, error)]);
    } finally { setPending(false); }
  }}>
    <label className="relative flex min-h-16 cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-slate-300 bg-slate-50 p-3 text-center text-sm focus-within:ring-2"
      onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); void pick(Array.from(event.dataTransfer.files)); }}>
      <ImagePlus size={18} />{t('chat.stickerChooseImages')}
      <input type="file" className="absolute inset-0 size-full cursor-pointer opacity-0" accept={stickerTypes} multiple disabled={busy || pending || remaining <= 0}
        onChange={event => { void pick(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />
    </label>
    {errors.map((error, index) => <p key={index} role="alert" className="break-words text-xs text-rose-700">{error}</p>)}
    {drafts.map(draft => <div key={draft.id} className="space-y-1 rounded-lg border border-slate-200 p-2">
      <div className="flex min-w-0 items-center gap-2">
        <StickerPreview file={draft.file} />
        <span className="min-w-0 flex-1 truncate text-xs">{draft.file.name}</span>
        <button type="button" className={iconButton} aria-label={t('common.close')} disabled={pending}
          onClick={() => setDrafts(previous => previous.filter(entry => entry.id !== draft.id))}><X size={16} /></button>
      </div>
      <StickerEmoji value={draft.emoji} change={emoji => {
        if (!pending) setDrafts(previous => previous.map(entry => entry.id === draft.id ? { ...entry, emoji, error: undefined } : entry));
      }} />
      {draft.error && <p role="alert" className="text-xs text-rose-700">{draft.error}</p>}
    </div>)}
    <button className={actionButton} disabled={busy || pending || !drafts.length}>{t(pending ? 'chat.loading' : 'chat.stickerUpload')}</button>
  </form>;
}

function StickerEditor({ item, close, save, remove }: {
  item: ChatSticker; close: () => void; save: (data: { emoji: string; sort: number }) => void; remove: () => void;
}) {
  const t = useT();
  const formId = useId();
  const [emoji, setEmoji] = useState(item.emoji);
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
          save({ emoji, sort: Number(values.get('sort')) });
        }}>
        <div className="min-w-0 text-sm">{t('chat.emoji')}
          <StickerEmoji value={emoji} change={setEmoji} />
        </div>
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
  return <div className="space-y-3 text-slate-900">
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
          <input type="file" aria-label={t('chat.stickerCover')} accept={stickerTypes} disabled={busy}
            className="absolute inset-0 w-full cursor-pointer opacity-0" onChange={event => {
              const file = event.currentTarget.files?.[0] ?? null;
              event.currentTarget.value = '';
              if (!file) return;
              void run(async () => chatExpressionApi.uploadSticker(pack.id, await prepareSticker(file)));
            }} />
        </label>
      </div>
      <StickerUpload key={pack.id} pack={pack} busy={busy} refresh={refresh} />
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
      <div role="dialog" aria-modal="true" aria-label={t('chat.actions')} className="grid gap-2 p-3 text-slate-900">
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
