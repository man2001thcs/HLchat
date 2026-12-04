import { useEffect, useState } from 'react';
import { chatApi } from '../../services/chatApi.ts';

const avatarColors = ['bg-blue-700', 'bg-violet-700', 'bg-emerald-700', 'bg-rose-700',
  'bg-sky-700', 'bg-teal-700', 'bg-indigo-700', 'bg-orange-700'];

export function ChatAvatar({ id, name, source, attachmentId, small = false, large = false, online }: {
  id?: string; online?: boolean; name: string; source?: string | null; attachmentId?: string | null; small?: boolean; large?: boolean;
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
  let hash = 0;
  for (const character of id ?? name) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) >>> 0;
  return <span aria-hidden="true" className={'relative inline-grid shrink-0 place-items-center rounded-full font-semibold text-white '
    + avatarColors[hash % avatarColors.length] + (small ? ' size-7 text-xs' : large ? ' size-14 text-base' : ' size-11 text-sm')}>
    {url && failed !== url ? <img src={url} alt="" className="size-full rounded-full object-cover" onError={() => setFailed(url)} />
      : Array.from(name.trim())[0]?.toLocaleUpperCase() || '•'}
    {online && <span className="absolute bottom-0 right-0 size-3 rounded-full border-2 border-white bg-emerald-600" />}
  </span>;
}
