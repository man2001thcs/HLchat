import { useEffect, useRef, useState } from 'react';
import { FileText, Image as ImageIcon, Pause, Play } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatApi, chatError, type ChatAttachment } from '../../services/chatApi.ts';
import { useReducedMotion } from '../../services/preferenceStore.ts';
import { Modal } from './ChatModal.tsx';
import { actionButton } from './Composer.tsx';

function fileSize(bytes: number, locale: string) {
  const unit = bytes >= 1024 * 1024 ? 'megabyte' : 'kilobyte';
  return new Intl.NumberFormat(locale, { style: 'unit', unit, maximumFractionDigits: 1 })
    .format(bytes / (unit === 'megabyte' ? 1024 * 1024 : 1024));
}

const images = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);

function ChatAnimation({ file }: { file: ChatAttachment }) {
  const t = useT();
  const reduced = useReducedMotion();
  const [override, setOverride] = useState<boolean>();
  const playing = override ?? !reduced;
  const [url, setUrl] = useState('');
  const [error, setError] = useState<unknown>();
  const video = useRef<HTMLVideoElement>(null);
  const mp4 = file.mime_type === 'video/mp4';

  useEffect(() => { setOverride(undefined); }, [reduced]);
  useEffect(() => {
    if (!playing || url) return;
    const controller = new AbortController();
    void chatApi.attachment(file.id, controller.signal).then(link => {
      if (!controller.signal.aborted) setUrl(link);
    }).catch(error => { if (!controller.signal.aborted) setError(error); });
    return () => controller.abort();
  }, [file.id, playing, url]);
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    if (playing) void element.play().catch(() => {});
    else element.pause();
  }, [playing, url]);
  return <div className="my-1 min-w-0">
    {url && (mp4 ? <video ref={video} src={url} autoPlay={playing} muted loop playsInline
      preload="none" className="max-h-48 max-w-full rounded object-contain" aria-label={file.file_name}
      onError={() => { setError(new Error('CHAT_ERROR')); setOverride(false); setUrl(''); }} />
      : playing && <img src={url} alt={file.file_name} loading="lazy" className="max-h-48 max-w-full rounded object-contain"
        onError={() => { setError(new Error('CHAT_ERROR')); setOverride(false); setUrl(''); }} />)}
    <button type="button" className={actionButton + ' mt-1 inline-flex max-w-full items-center gap-2 bg-white text-slate-900'}
      onClick={() => { setError(undefined); setOverride(!playing); }}
      aria-label={t(playing ? 'chat.gifPause' : 'chat.gifPlay')}>
      {playing ? <Pause size={16} /> : <Play size={16} />}<span className="truncate">{t(playing ? 'chat.gifPause' : 'chat.gifPlay')}</span>
    </button>
    <p className="mt-1 truncate text-xs">{file.file_name} · {fileSize(file.file_size, document.documentElement.lang)}</p>
    {error != null && <p className="text-xs" role="alert">{chatError(t, error)}</p>}
  </div>;
}

export function ChatMedia({ file }: { file: ChatAttachment }) {
  const animation = file.mime_type === 'image/gif' || file.mime_type === 'video/mp4' && Number(file.file_size) <= 8 * 1024 * 1024;
  return animation ? <ChatAnimation file={file} /> : <ChatFile file={file} />;
}

function ChatFile({ file }: { file: ChatAttachment }) {
  const t = useT();
  const image = images.has(file.mime_type);
  const [preview, setPreview] = useState('');
  const [full, setFull] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!image) return;
    const controller = new AbortController();
    chatApi.attachment(file.id, controller.signal).then(setPreview).catch(() => {});
    return () => controller.abort();
  }, [file.id, image]);

  const open = async () => {
    setError(null);
    setBusy(true);
    try {
      const url = await chatApi.attachment(file.id);
      if (image) setFull(url);
      else {
        const link = document.createElement('a');
        link.href = url;
        link.download = file.file_name;
        link.rel = 'noopener';
        link.target = '_blank';
        link.click();
      }
    } catch (error) { setError(error); }
    finally { setBusy(false); }
  };
  return <div className="my-1 min-w-0">
    <button type="button" disabled={busy} className="flex min-h-11 w-fit max-w-full flex-col items-start gap-2 rounded-xl border border-slate-200 bg-white p-2 text-left text-xs text-slate-900 hover:bg-slate-50"
      aria-label={t(image ? 'chat.viewImage' : 'chat.download', { name: file.file_name })} onClick={() => void open()}>
      {preview && <img src={preview} alt="" loading="lazy" onError={() => setPreview('')} className="max-h-48 max-w-full rounded-lg object-contain" />}
      <span className="flex max-w-full min-w-0 items-center gap-2">
        {image ? <ImageIcon size={17} className="shrink-0" /> : <FileText size={17} className="shrink-0" />}
        <span className="min-w-0">
          <span className="block truncate font-semibold">{file.file_name}</span>
          <span className="block text-slate-600">{fileSize(file.file_size, document.documentElement.lang)}</span>
        </span>
      </span>
    </button>
    {error != null && <p className="text-xs" role="alert">{chatError(t, error)}</p>}
    {full && <Modal fullScreen title={file.file_name} onClose={() => setFull('')}>
      <div className="flex min-h-0 flex-1 items-center justify-center"><img src={full} alt={file.file_name} className="max-h-full max-w-full object-contain" /></div>
    </Modal>}
  </div>;
}
