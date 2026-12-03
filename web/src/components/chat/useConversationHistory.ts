import { useEffect, useRef, useState } from 'react';
import { chatApi, type ChatMessage } from '../../services/chatApi.ts';
import { mergeMessages } from './chatModel.ts';

const pageSize = 50;

export function useConversationHistory(conversation: string, revision: number, target: ChatMessage | null, lastMessage?: string) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [olderError, setOlderError] = useState<unknown>(null);
  const [ready, setReady] = useState(false);
  const [olderBusy, setOlderBusy] = useState(false);
  const [hasOlder, setHasOlder] = useState(true);
  const [forced, setForced] = useState(0);
  const loaded = useRef<ChatMessage[]>([]);
  const archiveMode = useRef(Boolean(target?.archived));
  const olderRequest = useRef<AbortController | null>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const reactionReload = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reloadReactions = (id: string) => {
    if (!loaded.current.some(message => message.id === id && !message.archived)) return;
    if (reactionReload.current) return;
    reactionReload.current = setTimeout(() => {
      reactionReload.current = undefined;
      setForced(value => value + 1);
    }, 90);
  };
  useEffect(() => () => clearTimeout(reactionReload.current), []);

  useEffect(() => () => olderRequest.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      const first = loaded.current.find(message => !message.archived);
      if (target) {
        const upper = String(BigInt(target.seq) + 1n);
        const result = target.archived
          ? await chatApi.archive(conversation, upper, controller.signal)
          : await chatApi.messages(conversation, { before: upper }, controller.signal);
        return result.messages.map(message => target.archived ? { ...message, archived: true } : message);
      }
      if (!first) {
        const recent = (await chatApi.messages(conversation, {}, controller.signal)).messages;
        if (recent.length || loaded.current.length || !lastMessage) return recent;
        const older = await chatApi.archive(conversation, undefined, controller.signal);
        if (!controller.signal.aborted) {
          archiveMode.current = true;
          setHasOlder(Boolean(older.next_before));
        }
        return older.messages.map(message => ({ ...message, archived: true }));
      }
      const updates: ChatMessage[] = [];
      let cursor = String(BigInt(first.seq) - 1n);
      for (;;) {
        const page = (await chatApi.messages(conversation, { after: cursor }, controller.signal)).messages;
        updates.push(...page);
        if (page.length < pageSize) return updates;
        cursor = page.at(-1)!.seq;
      }
    };
    load().then(incoming => {
      if (controller.signal.aborted) return;
      const retained = target ? [] : loaded.current.filter(message => message.archived);
      const merged = mergeMessages(retained, incoming);
      loaded.current = merged;
      setMessages(merged);
      setReady(true);
      setError(null);
    }).catch(error => { if (!controller.signal.aborted) setError(error); });
    return () => controller.abort();
  }, [conversation, revision, target, forced, lastMessage]);

  const loadOlder = async () => {
    if (!ready || olderRequest.current || !hasOlder) return;
    const controller = new AbortController();
    olderRequest.current = controller;
    setOlderBusy(true);
    setOlderError(null);
    try {
      const before = loaded.current[0]?.seq;
      let incoming: ChatMessage[] = [];
      if (!archiveMode.current) {
        if (before) incoming = (await chatApi.messages(conversation, { before }, controller.signal)).messages;
        if (incoming.length < pageSize) archiveMode.current = true;
      }
      if (archiveMode.current && incoming.length === 0) {
        const result = await chatApi.archive(conversation, before, controller.signal);
        incoming = result.messages.map(message => ({ ...message, archived: true }));
        setHasOlder(Boolean(result.next_before));
      }
      if (controller.signal.aborted || !incoming.length) return;
      if (loaded.current.length) atBottom.current = false;
      loaded.current = mergeMessages(loaded.current, incoming);
      setMessages(loaded.current);
    } catch (error) { if (!controller.signal.aborted) setOlderError(error); }
    finally {
      olderRequest.current = null;
      if (!controller.signal.aborted) setOlderBusy(false);
    }
  };

  return { messages, ready, error, olderError, olderBusy, hasOlder, loadOlder, timeline, atBottom,
    remove: (ids: string[]) => { loaded.current = loaded.current.filter(message => !ids.includes(message.id)); setMessages(loaded.current); },
    reloadReactions, reload: () => setForced(value => value + 1),
    jumpBottom: () => { if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight; atBottom.current = true; },
  };
}
