import { useEffect, useRef, useState } from 'react';
import { chatApi, chatExpressionApi, type ChatDraft, type ChatExpression, type ChatMessage } from '../../services/chatApi.ts';
import { parseErpRecordLink } from '../../services/deepLink.ts';

export interface Outgoing {
  id: string;
  conversation: string;
  time: string;
  draft: ChatDraft;
  files: File[];
  gifToken?: string;
  progress: number;
  error?: unknown;
  message?: ChatMessage;
}

export function useChatOutbox(owner: string | undefined, refresh: () => Promise<void>) {
  const [queue, setQueue] = useState<{ owner: string | undefined; entries: Outgoing[] }>({ owner, entries: [] });
  const outbox = queue.owner === owner ? queue.entries : [];
  const setOutbox = (update: (rows: Outgoing[]) => Outgoing[]) => {
    setQueue(queue => {
      const current = queue.owner === owner ? queue.entries : [];
      const entries = update(current);
      return entries === current && queue.owner === owner ? queue : { owner, entries };
    });
  };
  const controllers = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const active = controllers.current;
    setQueue(queue => queue.owner === owner ? queue : { owner, entries: [] });
    return () => {
      active.forEach(controller => controller.abort());
      active.clear();
    };
  }, [owner]);

  const attempt = async (entry: Outgoing) => {
    if (controllers.current.has(entry.id)) return;
    const controller = new AbortController();
    controllers.current.set(entry.id, controller);
    const update = (changes: Partial<Outgoing>) => {
      if (!controller.signal.aborted) setOutbox(rows => rows.map(row => row.id === entry.id ? { ...row, ...changes } : row));
    };
    const draft = { ...entry.draft, attachments: [...entry.draft.attachments] };
    update({ error: undefined });
    try {
      if (entry.gifToken && !draft.attachments.length) {
        draft.attachments.push(await chatExpressionApi.uploadGif(entry.conversation, entry.gifToken, controller.signal));
        update({ draft: { ...draft, attachments: [...draft.attachments] } });
      }
      for (let i = draft.attachments.length; i < entry.files.length; i++) {
        const uploaded = await chatApi.upload(entry.conversation, entry.files[i], fraction =>
          update({ progress: (i + fraction) / entry.files.length }), controller.signal, !!draft.waveform);
        draft.attachments.push(uploaded);
        update({ draft: { ...draft, attachments: [...draft.attachments] } });
      }
      if (controller.signal.aborted) return;
      const message = await chatApi.send(entry.conversation, draft);
      update({ message, files: [] });
      if (!controller.signal.aborted) void refresh();
    } catch (error) { update({ error }); }
    finally { controllers.current.delete(entry.id); }
  };
  const send = (conversation: string, body: string, files: File[], replyToId?: string, expression?: ChatExpression) => {
    const clientId = crypto.randomUUID();
    const entry: Outgoing = {
      id: clientId, conversation, time: new Date().toISOString(),
      draft: { clientId, body, attachments: [], replyToId, stickerId: expression?.stickerId, waveform: expression?.waveform, poll: expression?.poll,
        mentionIds: expression?.mentionIds, erpLink: parseErpRecordLink(body) },
      files, gifToken: expression?.gifToken, progress: 0,
    };
    setOutbox(rows => [...rows, entry]);
    void attempt(entry);
  };
  const acknowledge = (messages: ChatMessage[]) => {
    const ids = new Set(messages.map(message => message.client_id).filter(Boolean));
    if (ids.size) setOutbox(rows => rows.some(row => ids.has(row.id) && row.message)
      ? rows.filter(row => !ids.has(row.id) || !row.message) : rows);
  };
  const discard = (id: string) => setOutbox(rows => rows.filter(row => row.id !== id));
  return { outbox, send, attempt, acknowledge, discard };
}
export type ChatOutbox = ReturnType<typeof useChatOutbox>;
