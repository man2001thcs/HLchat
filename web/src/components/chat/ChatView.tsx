import { ChannelDirectory, ChatDirectory, MentionInbox } from './ChatBasics.tsx';
import type { CallMedia } from '../../services/chatCallProtocol.ts';
import { UserCog } from 'lucide-react';
import { ChatSettings } from './ChatSettings.tsx';
import { useState } from 'react';
import { useT } from '../../i18n/index.ts';
import { chatApi, chatError, type ChatMessage } from '../../services/chatApi.ts';
import type { ErpRecordLink } from '../../services/deepLink.ts';
import { ConversationList } from './ConversationList.tsx';
import { ConversationPane } from './ConversationPane.tsx';
import { CreateConversation } from './ChatDialogs.tsx';
import { actionButton, iconButton } from './Composer.tsx';
import type { ChatInbox } from './useChatInbox.ts';
import type { ChatOutbox } from './useChatOutbox.ts';

export default function ChatView({ inbox, userId, outbox, openRecord, startCall, standalone }: {
  startCall: (conv: string, media: CallMedia) => void; standalone?: boolean; inbox: ChatInbox; outbox: ChatOutbox; userId: string; openRecord: (record: ErpRecordLink) => void;
}) {
  const t = useT();
  const { rows, selected, setSelected, revision, refresh, ready, error } = inbox;
  const [settings, setSettings] = useState(false);
  const [panel, setPanel] = useState<'people' | 'channels' | 'mentions'>();
  const [create, setCreate] = useState(false);
  const [target, setTarget] = useState<ChatMessage | null>(null);
  const [reply, setReply] = useState<ChatMessage | null>(null);
  const row = rows.find(conversation => conversation.id === selected);
  const selectedTarget = target && target.conversation_id === row?.id ? target : null;
  const selectedReply = reply && reply.conversation_id === row?.id ? reply : null;

  const select = (id: string | null) => {
    setTarget(null);
    setReply(null);
    setSelected(id);
    const url = new URL(window.location.href);
    if (id) url.searchParams.set('conv', id);
    else url.searchParams.delete('conv');
    window.history.replaceState(null, '', url);
  };
  const jump = (message: ChatMessage) => {
    select(message.conversation_id);
    setTarget(message);
  };

  return <div data-no-swipe className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-white text-slate-900 md:grid md:grid-cols-[minmax(0,17rem)_minmax(0,1fr)] lg:grid-cols-[22rem_minmax(0,1fr)]">
    <div className={'h-full min-h-0 min-w-0 flex-col ' + (row ? 'hidden md:flex' : 'flex')}>
      {error != null && <div role="alert" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-3 py-1 text-sm">
        <span>{chatError(t, error)}</span><button type="button" className={actionButton} onClick={() => void refresh()}>{t('chat.retry')}</button>
      </div>}
      {ready && selected && !row && <div role="status" className="border-b border-slate-200 px-3 py-2 text-sm">{t('chat.notFound')}</div>}
      <div className="min-h-0 flex-1"><ConversationList userId={userId} rows={rows} selected={selected} select={select} openNew={() => setCreate(true)} openResult={jump} ready={ready}
        openPanel={setPanel} heading={standalone ? t('chat.conversations') : undefined}
        actions={<button type="button" className={iconButton} onClick={() => setSettings(true)} aria-label={t('chat.accountSettings')} title={t('chat.accountSettings')}><UserCog size={19} /></button>} /></div>
    </div>
    {row ? <div className="h-full min-h-0 min-w-0">
      <ConversationPane key={row.id + '/' + (selectedTarget?.id ?? '')} row={row} rows={rows} userId={userId} revision={revision} target={selectedTarget}
        back={() => select(null)} latest={quoted => { setReply(quoted ?? null); setTarget(null); }} initialReply={selectedReply}
        jump={jump} refresh={refresh} outbox={outbox} openRecord={openRecord} startCall={media => startCall(row.id, media)} />
    </div> : <div className="hidden min-w-0 items-center justify-center bg-slate-50 px-4 text-center text-sm text-slate-600 md:flex">{t('chat.selectConversation')}</div>}
    {panel === 'people' && <ChatDirectory userId={userId} close={() => setPanel(undefined)} open={(id, media) => {
      setPanel(undefined); void refresh().then(() => { select(id); if (media) startCall(id, media); });
    }} />}
    {panel === 'channels' && <ChannelDirectory close={() => setPanel(undefined)} open={id => {
      setPanel(undefined); void refresh().then(() => select(id));
    }} />}
    {panel === 'mentions' && <MentionInbox close={() => setPanel(undefined)} open={message => {
      setPanel(undefined); jump(message); void chatApi.read(message.conversation_id, message.seq).then(refresh).catch(() => undefined);
    }} />}
    {settings && <ChatSettings close={() => setSettings(false)} standalone={standalone} />}
    {create && <CreateConversation userId={userId} onClose={() => setCreate(false)} created={async id => {
      setCreate(false);
      await refresh();
      select(id);
    }} />}
  </div>;
}
