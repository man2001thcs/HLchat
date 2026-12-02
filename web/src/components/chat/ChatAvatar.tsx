import { useEffect, useState } from 'react';
import { chatApi } from '../../services/chatApi.ts';

export function ChatAvatar({ name, source, attachmentId, small = false }: {
  name: string; source?: string | null; attachmentId?: string | null; small?: boolean;
}) {
  const [signed, setSigned] = useState<{ id: string; url: string }>();
  const [failed, setFailed] = useState('');
  useEffect(() => {
    if (!attachmentId) return;
    const controller = new AbortController();
    chatApi.attachment(attachmentId, controller.signal).then(url => {
      if (!controller.signal.aborted) setSigned({ id: attachmentId, url });
    }).catch(() => {});
    return () => controller.abort();
  }, [attachmentId]);
  const url = source ?? (signed?.id === attachmentId ? signed?.url : undefined);
  return <span aria-hidden="true" className={'grid shrink-0 place-items-center overflow-hidden rounded-full bg-slate-200 font-semibold text-slate-900 ' + (small ? 'h-7 w-7 text-xs' : 'h-10 w-10 text-sm')}>
    {url && failed !== url ? <img src={url} alt="" className="h-full w-full object-cover" onError={() => setFailed(url)} />
      : Array.from(name.trim())[0]?.toLocaleUpperCase() || '•'}
  </span>;
}
