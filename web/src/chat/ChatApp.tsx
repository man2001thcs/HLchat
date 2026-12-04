import { ChatSplash } from '../components/chat/ChatLoading.tsx';
import { ChatScreenLock, useChatScreenLock } from './ChatScreenLock.tsx';
import { useEffect, useRef, useState } from 'react';
import { Settings, X } from 'lucide-react';
import { useT } from '../i18n/index.ts';
import { showAlert } from '../components/common/dialogs.tsx';
import { useCall } from '../components/chat/calls/useCall.ts';
import { CallScreen } from '../components/chat/calls/CallScreen.tsx';
import { ChatLogin } from '../components/chat/ChatLogin.tsx';
import { beginChatOAuth } from '../components/chat/ChatOAuth.tsx';
import ChatView from '../components/chat/ChatView.tsx';
import { useChatInbox } from '../components/chat/useChatInbox.ts';
import { useChatOutbox } from '../components/chat/useChatOutbox.ts';
import { useChatSession } from '../components/chat/useChatSession.ts';
import { chatAuthApi, chatError, clearChatSession } from '../services/chatApi.ts';
import { erpRecordUrl } from '../services/deepLink.ts';
import { playNotifySound, prefersReducedMotion, reloadLocalPreferences, setLocalPreferences, usePreferences } from '../services/preferenceStore.ts';
import { ChatPwaActions } from './ChatPwaActions.tsx';
import { DisplaySettings } from './DisplaySettings.tsx';
import { isConversationId, postEmbedMessage, readErpMessage } from './embedBridge.ts';
import { embedded } from './mode.ts';
import { useVisualHeight } from './useVisualHeight.ts';

export function ChatApp() {
  const t = useT();
  const height = useVisualHeight();
  const desktop = Boolean(window.npcDesktop?.isDesktop);
  const { reduceMotion } = usePreferences();
  useEffect(() => {
    if (embedded) return;
    return window.npcDesktop?.onTransitionEffects?.(value => {
      if (value === 'off' || value === 'on') setLocalPreferences({ reduceMotion: value });
    });
  }, []);
  useEffect(() => {
    if (embedded) return;
    const report = () => window.npcDesktop?.setTransitionEffectsState?.(!prefersReducedMotion());
    report();
    window.addEventListener('hlchat:motion-change', report);
    return () => window.removeEventListener('hlchat:motion-change', report);
  }, [reduceMotion]);
  const [owner, setOwner] = useState<string>();
  const [display, setDisplay] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [oauth, setOauth] = useState<'idle' | 'busy' | 'failed'>(() =>
    new URLSearchParams(location.search).get('oauth') === 'failed' ? 'failed' : 'idle');
  const { account, loading } = useChatSession(!embedded || (Boolean(owner) && !signedOut));
  const lock = useChatScreenLock(account, !embedded);
  const visibleAccount = lock.pending || lock.status?.locked ? undefined : account;
  const calls = useCall(visibleAccount);
  const inbox = useChatInbox(visibleAccount, desktop, true, message => {
    void showAlert(message);
    playNotifySound();
  }, Boolean(lock.status?.minutes));
  const outbox = useChatOutbox(visibleAccount, inbox.refresh);
  const { setSelected } = inbox;
  const silent = useRef<AbortController | null>(null);
  const tried = useRef(false);

  useEffect(() => {
    const select = (id: string) => {
      if (!isConversationId(id)) return;
      const url = new URL(location.href);
      url.searchParams.set('conv', id);
      history.replaceState(null, '', url);
      setSelected(id);
    };
    if (!embedded) return window.npcDesktop?.onOpenConversation(select);

    const parent = window.parent;
    const receive = (event: MessageEvent) => {
      const data = readErpMessage(event, parent, location.origin);
      if (data?.type === 'npc-erp:prefs') {
        const old = sessionStorage.getItem('hlchat-erp-owner');
        if (old !== data.userId) {
          clearChatSession();
          sessionStorage.setItem('hlchat-erp-owner', data.userId);
        }
        reloadLocalPreferences();
        setOwner(data.userId);
      } else if (data?.type === 'npc-erp:open-conversation') select(data.id);
      else if (data?.type === 'npc-erp:logout') {
        silent.current?.abort();
        setSignedOut(true);
        void chatAuthApi.logout().catch(() => {});
      }
    };
    window.addEventListener('message', receive);
    postEmbedMessage(parent, { type: 'npc-chat:ready', v: 1, closeButton: true });
    return () => window.removeEventListener('message', receive);
  }, [setSelected]);

  useEffect(() => {
    if (!embedded || !owner || loading || account || signedOut || tried.current || oauth === 'failed') return;
    tried.current = true;
    const controller = new AbortController();
    silent.current = controller;
    setOauth('busy');
    void beginChatOAuth(true, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])).then(() => setOauth('idle')).catch(() => {
      if (!controller.signal.aborted) setOauth('failed');
    });
  }, [owner, account, loading, signedOut, oauth]);

  const inCall = calls.phase === 'active' || calls.phase === 'outgoing';
  useEffect(() => {
    window.npcDesktop?.setInCall?.(inCall);
    return () => window.npcDesktop?.setInCall?.(false);
  }, [inCall]);
  useEffect(() => {
    if (embedded) postEmbedMessage(window.parent, { type: 'npc-chat:unread', v: 1, count: inbox.unread });
  }, [inbox.unread]);

  if (lock.status?.locked) return <ChatScreenLock status={lock.status} unlock={lock.unlock} />;
  if (lock.pending && lock.error == null) return <div className="h-dvh" style={{ height }}><ChatSplash /></div>;
  if (lock.pending) return <div className="p-4 text-sm" role="status">
    {chatError(t, lock.error)}
    <button className="ml-2 min-h-10 underline" onClick={() => void chatAuthApi.logout()}>{t('chat.signOut')}</button>
  </div>;
  return <div className="flex h-dvh min-w-0 flex-col overflow-hidden bg-white text-slate-900" style={{ height }}>
    {!embedded && !account && <header className={'flex shrink-0 flex-wrap items-center gap-2 px-3 py-1 pt-[max(0.25rem,env(safe-area-inset-top))] '
      + (account ? 'chat-chrome-fill justify-between text-white' : 'justify-end bg-slate-50 text-slate-700')}>
      {account && <h1 className="text-lg font-bold sm:text-xl">{t('chat.title')}</h1>}
      <div className="flex items-center gap-1">
      {!desktop && <ChatPwaActions signedIn={!!account} />}
      <button type="button" className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-2 rounded-lg px-2 text-sm font-semibold hover:bg-white/10"
        aria-label={t('prefs.title')} aria-pressed={display} onClick={() => setDisplay(value => !value)}>
        <Settings size={18} /><span className="hidden sm:inline">{t('prefs.title')}</span>
      </button>
      </div>
    </header>}
    <main className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
      {account && <CallScreen controller={calls} user={account} rows={inbox.rows} />}
      {display && <div className="absolute inset-0 z-30 flex flex-col bg-white">
        {account && <div className="flex shrink-0 items-center gap-2 border-b border-slate-200 px-3 py-1.5 pt-[max(0.375rem,env(safe-area-inset-top))]">
          <h2 className="min-w-0 flex-1 truncate text-base font-bold">{t('prefs.title')}</h2>
          <button type="button" className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full hover:bg-slate-100" aria-label={t('common.close')} onClick={() => setDisplay(false)}><X size={18} /></button>
        </div>}
        <div className="min-h-0 flex-1 overflow-y-auto"><DisplaySettings /></div>
      </div>}
      {!signedOut && (loading || (embedded && !owner) || oauth === 'busy'
        ? <ChatSplash label={oauth === 'busy' ? t('chat.splashSigningIn') : undefined} />
        : account
          ? <ChatView toolbar={embedded ? undefined : <>
            {!desktop && <ChatPwaActions signedIn compact />}
            <button type="button" className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full hover:bg-slate-100 sm:min-h-10 sm:min-w-10"
              aria-label={t('prefs.title')} title={t('prefs.title')} aria-pressed={display} onClick={() => setDisplay(value => !value)}><Settings size={19} /></button>
          </>} inbox={inbox} outbox={outbox} userId={account} startCall={calls.start} standalone={!embedded} openRecord={record => {
            const path = erpRecordUrl(record);
            if (embedded) postEmbedMessage(window.parent, { type: 'npc-chat:open-erp', v: 1, path });
            else window.open(path, '_blank', 'noopener,noreferrer');
          }} />
          : <div className="h-full overflow-y-auto"><ChatLogin oauthFailed={oauth === 'failed'} /></div>)}
    </main>
  </div>;
}
