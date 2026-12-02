import { useEffect, useState } from 'react';
import { chatBasicsApi } from '../../services/chatApi.ts';

export function ChatLinkCard({ id, url }: { id: string; url: string }) {
  const [card, setCard] = useState<{ title: string; description: string; image?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    setCard(undefined);
    void chatBasicsApi.preview(id, controller.signal).then(async preview => {
      if (controller.signal.aborted) return;
      setCard(preview);
      if (!preview.hasImage) return;
      const blob = await chatBasicsApi.previewImage(id, controller.signal);
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setCard({ ...preview, image: objectUrl });
    }).catch(() => undefined);
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [id, url]);
  if (!card || (!card.title && !card.description && !card.image)) return null;
  return <a className="mt-2 block min-h-10 rounded-lg border border-slate-200 bg-white p-2 text-slate-900"
    href={url} target="_blank" rel="noopener noreferrer">
    {card.title && <p className="text-sm font-semibold">{card.title}</p>}
    {card.description && <p className="text-xs">{card.description}</p>}
    {card.image && <img src={card.image} alt="" className="mt-1 max-h-36 max-w-full rounded object-contain" />}
  </a>;
}
