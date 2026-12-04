import { embedded } from '../../chat/mode.ts';
import { showAlert } from '../common/dialogs.tsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../../i18n/index.ts';
import { getPreferences } from '../../services/preferenceStore.ts';
import { chatApi, chatBotApi, chatAuthApi, type ChatConversation } from '../../services/chatApi.ts';
import { useChatRealtime } from '../../services/chatRealtime.ts';
import { isMuted, unreadTotal } from './chatModel.ts';

declare global {
  interface Window {
    npcDesktop?: {
      isDesktop: true;
      setInCall?: (active: boolean) => void;
      onTransitionEffects?: (callback: (value: 'off' | 'on') => void) => () => void;
      setTransitionEffectsState?: (enabled: boolean) => void;
      incomingCall?: () => void;
      dial?: (phone: string) => void;
      setBadge: (count: number) => void;
      notify: (notification: { title: string; body: string; conversationId: string }) => void;
      onOpenConversation: (callback: (conversationId: string) => void) => () => void;
    };
  }
}

import { onChatStateChanged } from '../../chat/chatStateEvents.ts';
export function useChatInbox(userId: string | undefined, desktop: boolean, active: boolean, notifyInApp: (message: string) => void, privateNotifications = false) {
  const [inbox, setInbox] = useState<{ owner: string; rows: ChatConversation[] }>();
  const rows = inbox?.owner === userId ? inbox?.rows ?? [] : [];
  const [error, setError] = useState<unknown>(null);
  const [ready, setReady] = useState(false);
  const [selected, setSelected] = useState<string | null>(() => new URLSearchParams(location.search).get('conv'));
  const [revision, setRevision] = useState(0);
  const snapshots = useRef<ChatConversation[]>([]);
  const activeRequest = useRef<AbortController | null>(null);
  const notifications = useRef(new Set<string>());
  const notifyRef = useRef(notifyInApp);
  notifyRef.current = notifyInApp;
  const view = useRef({ desktop, active, selected });
  view.current = { desktop, active, selected };

  const refresh = useCallback(async () => {
    if (!userId) return;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    try {
      const { conversations } = await chatApi.conversations(controller.signal);
      if (controller.signal.aborted) return;
      const previous = new Map(snapshots.current.map(row => [row.id, row]));
      for (const row of conversations) {
        const message = row.last_message;
        const before = previous.get(row.id);
        const newMessage = message?.sender_id && message.sender_id !== userId
          && message.id !== before?.last_message?.id && Number(row.unread_count);
        const latestMention = !!newMessage && !!message?.mentions?.includes(userId);
        const moreMentions = (row.mention_count ?? 0) > (before?.mention_count ?? 0);
        if (notifications.current.has(row.id) && (moreMentions || latestMention || (newMessage && !isMuted(row)))) {
          const foreground = document.visibilityState === 'visible' && document.hasFocus();
          if (foreground && view.current.active && view.current.selected === row.id) continue;
          const showMessage = row.push_preview && (!privateNotifications || (foreground && !view.current.desktop)) && newMessage && (!moreMentions || latestMention);
          const title = showMessage ? message?.sender_name || row.title || t('chat.title') : t('chat.title');
          const body = showMessage && message?.body ? Array.from(message.body).slice(0, 160).join('') :
            t(moreMentions || latestMention ? 'chat.mentioned' : 'chat.newMessage');
          if (view.current.desktop && window.npcDesktop?.notify) {
            window.npcDesktop.notify({ title, body, conversationId: row.id });
          } else if (foreground) {
            notifyRef.current(body);
          } else if (!embedded && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            void navigator.serviceWorker?.getRegistration('/chat-app/').then(registration => {
              if (registration?.scope !== new URL('/chat-app/', location.origin).href) return;
              return registration.showNotification(title, {
                body, tag: 'chat-' + row.id, data: { conversationId: row.id },
              });
            }).catch(() => {});
          }
        }
      }
      notifications.current.clear();
      snapshots.current = conversations;
      setInbox({ owner: userId, rows: conversations });
      setError(null);
      setReady(true);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure);
    }
  }, [userId, privateNotifications]);
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;

  useEffect(() => {
    snapshots.current = [];
    notifications.current.clear();
    setInbox(undefined);
    setReady(false);
    setError(null);
    void latestRefresh.current();
    return () => activeRequest.current?.abort();
  }, [userId]);

  const eventBatch = useRef<{ timer?: ReturnType<typeof setTimeout>; conversations: Set<string> }>({ conversations: new Set() });
  useEffect(() => () => {
    clearTimeout(eventBatch.current.timer);
    eventBatch.current = { conversations: new Set() };
  }, [userId]);
  const currentUser = useRef(userId);
  currentUser.current = userId;
  const lastAnswer = useRef<{ id: string; owner: string | undefined } | undefined>(undefined);
  useChatRealtime(signal => {
    if (signal.type === 'bot-answer') {
      if (lastAnswer.current?.id === signal.id && lastAnswer.current.owner === userId) return;
      lastAnswer.current = { id: signal.id, owner: userId };
      void chatBotApi.answer(signal.id).then(answer => {
        if (!answer.text || currentUser.current !== userId || document.querySelector('[data-chat-screen-locked]')) return;
        if (answer.alert) void showAlert(answer.text);
        else notifyRef.current(answer.text);
      }).catch(() => {});
      return;
    }
    if (signal.type === 'chat-typing' || signal.type === 'chat-react') return;
    if (signal.type === 'chat') notifications.current.add(signal.conv);
    const batch = eventBatch.current;
    batch.conversations.add(signal.conv);
    if (batch.timer) return;
    batch.timer = setTimeout(() => {
      batch.timer = undefined;
      if (view.current.selected && batch.conversations.has(view.current.selected)) setRevision(value => value + 1);
      batch.conversations.clear();
      void latestRefresh.current();
    }, 150);
  }, () => {
    setRevision(value => value + 1);
    void refresh();
  }, !!userId);

  useEffect(() => onChatStateChanged(() => {
    setRevision(value => value + 1);
    void latestRefresh.current();
  }), []);

  useEffect(() => {
    if (!userId || desktop || embedded) return;
    const sync = () => void chatAuthApi.syncWebPush(getPreferences().language).catch(() => undefined);
    sync();
    window.addEventListener('focus', sync);
    return () => window.removeEventListener('focus', sync);
  }, [userId, desktop]);

  const unread = unreadTotal(rows);
  useEffect(() => {
    if (desktop) window.npcDesktop?.setBadge?.(unread);
  }, [desktop, unread]);
  return { rows, error, ready, unread, refresh, selected, setSelected, revision };
}
export type ChatInbox = ReturnType<typeof useChatInbox>;
