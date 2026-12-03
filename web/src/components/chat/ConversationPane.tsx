import { ForwardDialog, conversationTitle } from './ChatBasics.tsx';
import type { CallMedia } from '../../services/chatCallProtocol.ts';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Cloud, Info, MessageCircle, MoreHorizontal, Phone, PhoneCall, Pin, Search, Video } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatApi, chatBasicsApi, chatError, chatExpressionApi, type ChatConversation, type ChatMessage } from '../../services/chatApi.ts';
import { parseErpRecordLink, type ErpRecordLink } from '../../services/deepLink.ts';
import { useChatRealtime } from '../../services/chatRealtime.ts';
import { fmtDate } from '../../utils/localeDate.ts';
import { ExpressionPanel } from './ExpressionPicker.tsx';
import { ContentTabs, ConversationContent } from './ConversationContent.tsx';
import type { ConversationContentKind } from '../../services/chatApi.ts';
import { showAlert, showConfirm } from '../common/dialogs.tsx';
import { Composer, actionButton, iconButton } from './Composer.tsx';
import { EmojiPicker } from './EmojiPicker.tsx';
import { ReactionShortcuts } from './MessageReactions.tsx';
import { ChatAvatar } from './ChatAvatar.tsx';
import { ConversationInfo } from './ChatDialogs.tsx';
import { MessageSearch } from './MessageSearch.tsx';
import { mergeMessages, messageGroups, messageText } from './chatModel.ts';
import { EditMessageComposer } from './EditMessageComposer.tsx';
import { MessageBubble } from './MessageBubble.tsx';
import { useConversationHistory } from './useConversationHistory.ts';
import { VirtualMessages } from './VirtualMessages.tsx';
import type { ChatOutbox } from './useChatOutbox.ts';

export function ConversationPane({ row, rows, userId, revision, target, back, latest, initialReply, jump, refresh, outbox, openRecord, startCall }: {
  row: ChatConversation; rows: ChatConversation[]; userId: string; revision: number; target: ChatMessage | null; back: () => void; latest: (reply?: ChatMessage) => void; initialReply: ChatMessage | null;
  jump: (message: ChatMessage) => void; refresh: () => Promise<void>; outbox: ChatOutbox; startCall: (media: CallMedia) => void; openRecord: (record: ErpRecordLink) => void;
}) {
  const t = useT();
  const history = useConversationHistory(row.id, revision, target, row.last_message?.id);
  const [editing, setEditing] = useState<ChatMessage | null>(null);
  const [reply, setReply] = useState<ChatMessage | null>(initialReply);
  const [selection, setSelection] = useState<string[]>([]);
  const [forward, setForward] = useState<string[]>();
  const [pinIndex, setPinIndex] = useState(0);
  const pins = row.pinned_message_ids ?? (row.pinned_message_id ? [row.pinned_message_id] : []);
  const pinId = pins[pinIndex % pins.length];
  const posting = row.kind !== 'channel' || row.role === 'admin';
  const toggle = (id: string) => setSelection(ids => ids.includes(id) ? ids.filter(candidate => candidate !== id) :
    ids.length < 100 ? [...ids, id] : ids);
  const [menu, setMenu] = useState<string | null>(null);
  const [moreReactions, setMoreReactions] = useState(false);
  const menuAnchor = useRef<HTMLElement>(null);
  const headerAnchor = useRef<HTMLButtonElement>(null);
  const header = useRef<HTMLElement>(null);
  const [contentTab, setContentTab] = useState<ConversationContentKind>('all');
  const [findFiles, setFindFiles] = useState(false);
  const browsing = row.kind === 'saved' && (contentTab !== 'all' || findFiles) && !target;
  const [headerMenu, setHeaderMenu] = useState(false);
  const [info, setInfo] = useState(false);
  const [search, setSearch] = useState(false);
  const [revealedMessage, setRevealedMessage] = useState<{ id: string }>();
  const [pinned, setPinned] = useState<ChatMessage | null>(null);
  const [typing, setTyping] = useState<string[]>([]);
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible' && document.hasFocus());
  const [nearBottom, setNearBottom] = useState(true);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const lastMarked = useRef('0');
  const [readAttempt, setReadAttempt] = useState(0);

  useChatRealtime(signal => {
    if (signal.conv !== row.id) return;
    if (signal.type === 'chat-react') { history.reloadReactions(signal.id); return; }
    if (signal.type !== 'chat-typing' || signal.userId === userId) return;
    const id = signal.userId;
    clearTimeout(timers.current.get(id));
    setTyping(users => users.includes(id) ? users : [...users, id]);
    timers.current.set(id, setTimeout(() => {
      timers.current.delete(id);
      setTyping(users => users.filter(user => user !== id));
    }, 4500));
  }, () => {});
  useEffect(() => () => timers.current.forEach(timer => clearTimeout(timer)), []);
  useEffect(() => {
    const update = () => setVisible(document.visibilityState === 'visible' && document.hasFocus());
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  const pending = outbox.outbox.filter(entry => entry.conversation === row.id);
  const saved = useMemo(() => mergeMessages(pending.flatMap(entry => entry.message ? [entry.message] : []), history.messages),
    [history.messages, outbox.outbox, row.id]);
  const current = target ? history.messages : saved;
  const byId = useMemo(() => new Map(current.map(message => [message.id, message])), [current]);
  const clientIds = new Set(current.map(message => message.client_id));
  const messages = useMemo(() => messageGroups(current), [current]);
  const memberById = useMemo(() => new Map(row.members.map(person => [person.id, person])), [row.members]);
  const currentPin = pinId ? byId.get(pinId) || (pinned?.id === pinId ? pinned : null) : null;
  useEffect(() => {
    if (!pinId || currentPin) return;
    const controller = new AbortController();
    chatApi.message(pinId, controller.signal).then(message => {
      if (!controller.signal.aborted && message.conversation_id === row.id) setPinned(message);
    }).catch(() => {});
    return () => controller.abort();
  }, [row.id, pinId, currentPin]);
  const actionable = menu ? byId.get(menu) : undefined;
  const pinAdmin = ['group', 'channel', 'saved'].includes(row.kind) && row.role === 'admin';
  const editAllowed = actionable && !actionable.archived && !actionable.recalled_at && actionable.sender_id === userId
    && Date.now() - +new Date(actionable.created_at) < 15 * 60_000;
  const latestSeq = saved.at(-1)?.seq;
  useEffect(() => {
    if (row.marked_unread) void chatApi.me(row.id, { markedUnread: false }).then(refresh).catch(() => undefined);
  }, [row.id]);
  const acknowledge = outbox.acknowledge;

  useEffect(() => { acknowledge(history.messages); }, [history.messages, outbox.outbox]);
  useLayoutEffect(() => {
    if (!target && history.atBottom.current) history.jumpBottom();
  }, [current, outbox.outbox, target]);
  useEffect(() => {
    if (!visible || !nearBottom || target || !latestSeq || BigInt(latestSeq) <= BigInt(row.last_read_seq)
      || BigInt(latestSeq) <= BigInt(lastMarked.current)) return;
    lastMarked.current = latestSeq;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    chatApi.read(row.id, latestSeq).then(refresh).catch(() => {
      if (lastMarked.current === latestSeq) lastMarked.current = '0';
      if (!disposed) retry = setTimeout(() => setReadAttempt(value => value + 1), 3000);
    });
    return () => { disposed = true; clearTimeout(retry); };
  }, [visible, nearBottom, target, latestSeq, row.id, row.last_read_seq, revision, readAttempt]);

  const guard = async (operation: () => Promise<unknown>) => {
    try { await operation(); history.reload(); void refresh(); }
    catch (error) { void showAlert(chatError(t, error)); }
  };
  const react = async (message: ChatMessage, emoji: string) => {
    try {
      await chatExpressionApi.react(message.id, emoji, !!message.reactions?.some(item => item.emoji === emoji && item.mine));
      history.reloadReactions(message.id);
    } catch (error) { void showAlert(chatError(t, error)); }
  };
  const closeMenu = () => { setMenu(null); setMoreReactions(false); };
  const flash = (id: string) => {
    if (byId.has(id)) {
      setRevealedMessage({ id });
      return;
    }
    void chatApi.message(id).then(message => {
      if (message.conversation_id === row.id && history.timeline.current) jump(message);
    }).catch(error => { if (history.timeline.current) void showAlert(chatError(t, error)); });
  };
  const hide = async () => {
    if (!await showConfirm(t('chat.hideSelected'))) return;
    await guard(async () => {
      await chatBasicsApi.hide(row.id, selection);
      history.remove(selection);
      setSelection([]);
    });
  };
  const callCount = row.call_member_count ?? row.member_count;
  const canCall = !['saved','channel'].includes(row.kind) && callCount >= 2 && callCount <= 4 && !(row.kind === 'direct' && row.members.some(person => person.retired));
  const peer = row.kind === 'direct' ? row.members.find(person => person.id !== userId) : undefined;
  const title = conversationTitle(t, row);
  const dial = row.kind === 'direct' && row.member_count === 2 && row.callable_phone && /^[+][1-9][0-9]{1,14}$/.test(row.callable_phone) ? row.callable_phone : null;
  const names = typing.map(id => row.members.find(person => person.id === id)?.name).filter(Boolean).join(', ');

  return <section data-chat-pane className="flex h-full min-h-0 min-w-0 flex-col bg-white" aria-label={conversationTitle(t, row)}>
    <header ref={header} className="flex shrink-0 items-center gap-0.5 border-b border-slate-200 bg-white px-1 py-2 pt-[max(0.5rem,env(safe-area-inset-top))] sm:gap-1 sm:px-3">
      <button type="button" className={iconButton + ' md:hidden'} aria-label={t('chat.back')} onClick={back}><ArrowLeft size={20} /></button>
      {row.kind === 'saved' ? <Cloud className="size-9 shrink-0 rounded-full bg-sky-100 p-2 text-sky-700" aria-hidden="true" /> :
        <ChatAvatar id={peer?.id ?? row.id} name={title} source={peer?.avatar} attachmentId={row.avatar_attachment_id} />}
      <div className="ml-1 min-w-0 flex-1">
        <h2 className="truncate text-sm font-bold sm:text-base" title={title}>{title}</h2>
        <p className="truncate text-xs text-slate-600">{row.kind === 'direct' ? (peer?.retired ? t('chat.retired') : t('chat.direct')) : row.kind === 'saved' ? t('chat.cloudDescription') : t('chat.memberCount', { n: row.member_count })}</p>
      </div>
      {canCall && <>
        <button type="button" className={iconButton} title={t('chat.callAudio')} aria-label={t('chat.callAudio')} onClick={() => startCall('audio')}><Phone size={18} /></button>
        <button type="button" className={iconButton} title={t('chat.callVideo')} aria-label={t('chat.callVideo')} onClick={() => startCall('video')}><Video size={18} /></button>
      </>}
      {dial && <a className={iconButton + ' max-md:hidden'} title={t('chat.callTelephone')} aria-label={t('chat.callTelephone')} href={'tel:' + dial}
        onClick={event => { if (window.npcDesktop?.dial) { event.preventDefault(); window.npcDesktop.dial(dial); } }}><PhoneCall size={18} /></a>}
      <button type="button" className={iconButton + ' max-md:hidden'} aria-label={t('chat.searchMessages')} title={t('chat.searchMessages')} onClick={() => setSearch(true)}><Search size={18} /></button>
      <button type="button" className={iconButton + ' max-md:hidden'} aria-label={t('chat.conversationInfo')} title={t('chat.conversationInfo')} onClick={() => setInfo(true)}><Info size={18} /></button>
      <button ref={headerAnchor} type="button" className={iconButton + ' md:hidden'} aria-label={t('common.moreActions')} aria-expanded={headerMenu}
        onClick={() => setHeaderMenu(true)}><MoreHorizontal size={20} /></button>
    </header>
    {row.kind === 'saved' && !target && <div className="shrink-0 border-b border-slate-200 px-2 py-1 sm:px-3">
      <div className="flex items-start gap-1">
        <div className="min-w-0 flex-1"><ContentTabs tab={contentTab} select={tab => { setContentTab(tab); setFindFiles(false); }} /></div>
        {contentTab === 'all' && <button type="button" aria-label={t('chat.findFileName')} aria-pressed={findFiles}
          className={iconButton + (findFiles ? ' bg-slate-200' : '')} onClick={() => setFindFiles(value => !value)}><Search size={17} /></button>}
      </div>
    </div>}
    {browsing ? <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 sm:p-4">
      <ConversationContent id={row.id} kind={contentTab} revision={revision} />
    </div> : <>

    {pinId && <div className="flex shrink-0 items-center gap-2 border-b border-slate-200 bg-slate-50 px-2">
      <button type="button" className="flex min-h-10 min-w-0 flex-1 items-center gap-2 text-left text-xs" onClick={() => flash(pinId)}>
        <Pin size={15} className="shrink-0" /><span className="truncate">{(currentPin && messageText(t, currentPin)) || t('chat.pinnedMessage')}</span>
      </button>
      {pins.length > 1 && <button type="button" className={iconButton + ' text-xs'} aria-label={t('chat.nextPin')}
        onClick={() => setPinIndex(index => (index + 1) % pins.length)}>{pinIndex % pins.length + 1}/{pins.length}</button>}
    </div>}
    {!!selection.length && <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-slate-200 px-2 py-1">
      <span className="px-1 text-xs">{t('chat.selectedMessages', { n: selection.length })}</span>
      <button type="button" className={actionButton} onClick={() => setForward(selection)}>{t('chat.forward')}</button>
      <button type="button" className={actionButton} onClick={() => void hide()}>{t('chat.hideSelected')}</button>
      <button type="button" className={actionButton} onClick={() => void guard(() => navigator.clipboard.writeText(
        current.filter(message => selection.includes(message.id)).map(message => message.body).filter(Boolean).join('\n')
      ))}>{t('chat.copy')}</button>
      <button type="button" className={actionButton} onClick={() => setSelection([])}>{t('common.cancel')}</button>
    </div>}
    {target && <button type="button" className={actionButton + ' m-2 shrink-0 self-end'} onClick={() => latest()}>{t('chat.backToLatest')}</button>}
    <div ref={history.timeline} className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain bg-slate-50 px-2 pb-3 sm:px-5 [overflow-anchor:none]" onScroll={event => {
      const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
      const bottom = scrollHeight - scrollTop - clientHeight < 80;
      history.atBottom.current = bottom;
      setNearBottom(bottom);
      if (scrollTop <= 48 && !history.olderError) void history.loadOlder();
    }}>
      <div>
        <div className="flex justify-center pt-2">
          {history.ready && history.hasOlder && <button className="min-h-11 rounded-full px-3 text-xs font-semibold text-slate-600 hover:bg-slate-100" disabled={history.olderBusy} onClick={() => void history.loadOlder()}>
            {t(history.olderBusy ? 'chat.loading' : 'chat.older')}
          </button>}
        </div>
        {history.error != null || history.olderError != null ? <div className="space-y-1 py-2 text-center text-sm" role="alert">
          <p>{chatError(t, history.error ?? history.olderError)}</p>
          <button type="button" className={actionButton} onClick={history.olderError ? () => void history.loadOlder() : history.reload}>{t('chat.retry')}</button>
        </div> : !history.ready || !messages.length ? <div className="px-4 py-10 text-center text-sm text-slate-600">
          {history.ready && <MessageCircle size={30} className="mx-auto mb-3" aria-hidden="true" />}
          <p>{t(history.ready ? 'chat.noMessages' : 'chat.loading')}</p>
        </div> : null}
        <VirtualMessages live={history.ready && !target} rows={messages} timeline={history.timeline} atBottom={history.atBottom} targetId={target?.id} reveal={revealedMessage}
          render={({ message, newDay, newGroup }) => <>
          {newDay && <div className="my-4 flex items-center gap-3 text-xs text-slate-600 before:h-px before:flex-1 before:bg-slate-200 after:h-px after:flex-1 after:bg-slate-200"><time dateTime={message.created_at} className="rounded-full border border-slate-200 bg-white px-2.5 py-1">{fmtDate(message.created_at)}</time></div>}
          <MessageBubble message={message} revision={revision} avatar={message.sender_id ? memberById.get(message.sender_id)?.avatar : undefined} mine={message.sender_id === userId} startGroup={newGroup}
            quoted={message.reply_to_id ? byId.get(message.reply_to_id) : undefined} highlight={(revealedMessage?.id ?? target?.id) === message.id}
            callBack={canCall && message.meta?.media ? () => startCall(message.meta!.media!) : undefined}
            selected={selection.includes(message.id)} toggleSelection={selection.length && !message.recalled_at &&
              !['system', 'call'].includes(message.kind) ? () => toggle(message.id) : undefined}
            members={row.members} canClosePoll={pinAdmin || message.sender_id === userId}
            openMenu={anchor => { menuAnchor.current = anchor; setMoreReactions(false); setMenu(message.id); }} react={emoji => void react(message, emoji)} flash={flash} openRecord={openRecord} />
        </>} />
        {!target && pending.filter(entry => !clientIds.has(entry.id)).map(entry => <div key={entry.id} className="mt-2 ml-auto w-fit max-w-[83%] rounded-2xl chat-chrome-fill px-3 py-2 text-sm text-white [overflow-wrap:anywhere]">
          <p className="whitespace-pre-wrap">{entry.draft.body || (entry.draft.stickerId ? t('chat.sticker') : entry.gifToken ? t('chat.gif') : entry.draft.poll?.question ?? (entry.draft.waveform ? t('chat.voiceMessage') : ''))}</p>
          {entry.files.map((file, index) => <p className="text-xs" key={index}>{file.name}</p>)}
          {!entry.error && !!entry.files.length && entry.progress < 1 && <progress className="my-1 w-full min-w-0" value={entry.progress} max={1} aria-label={t('chat.uploading')} />}
          <p className="text-xs" role={entry.error ? 'alert' : 'status'}>{entry.error ? chatError(t, entry.error) : t(entry.progress < 1 && entry.files.length ? 'chat.uploading' : 'chat.sending')}</p>
          {entry.error != null && <div className="flex flex-wrap gap-2 pt-1">
            <button type="button" className={actionButton + ' bg-white text-slate-900'} onClick={() => void outbox.attempt(entry)}>{t('chat.retry')}</button>
            <button type="button" className={actionButton + ' bg-white text-slate-900'} onClick={() => outbox.discard(entry.id)}>{t('common.cancel')}</button>
          </div>}
        </div>)}
      </div>
    </div>
    {!nearBottom && !target && <button type="button" className={actionButton + ' mx-2 mb-1 self-end'} onClick={history.jumpBottom}>{t('chat.backToLatest')}</button>}
    {names && <p className="shrink-0 truncate px-3 py-1 text-xs text-slate-600" role="status">{t('chat.typing', { name: names })}</p>}
    {!posting && <p className="shrink-0 border-t border-slate-200 p-2 text-center text-xs text-slate-600">{t('chat.channelReadOnly')}</p>}
    </>}
    {!target && posting && <div className="shrink-0" hidden={!!editing}><Composer row={row} userId={userId} hasBots={row.members.some(person => person.is_bot && !person.retired)} group={row.kind !== 'direct'} reply={reply} cancelReply={() => setReply(null)}
      send={(body, files, expression) => {
        setContentTab('all');
        setFindFiles(false);
        history.jumpBottom();
        outbox.send(row.id, body, files, reply?.id, expression);
        setReply(null);
      }} /></div>}
    {editing && <EditMessageComposer key={editing.id} message={editing} cancel={() => setEditing(null)} save={body => {
      setEditing(null);
      void guard(() => chatApi.edit(editing.id, body, parseErpRecordLink(body) ?? null));
    }} />}
    {headerMenu && <ExpressionPanel title={t('common.moreActions')} anchor={headerAnchor} bar={header} compact close={() => setHeaderMenu(false)}>
      <div className="grid gap-2" aria-label={t('common.moreActions')}>
        <button type="button" className={actionButton} onClick={() => { setHeaderMenu(false); setSearch(true); }}>{t('chat.searchMessages')}</button>
        <button type="button" className={actionButton} onClick={() => { setHeaderMenu(false); setInfo(true); }}>{t('chat.conversationInfo')}</button>
        {dial && <a className={actionButton + ' flex items-center justify-center'} href={'tel:' + dial}
          onClick={event => {
            setHeaderMenu(false);
            if (window.npcDesktop?.dial) { event.preventDefault(); window.npcDesktop.dial(dial); }
          }}>{t('chat.callTelephone')}</a>}
        <button type="button" className={actionButton} onClick={() => setHeaderMenu(false)}>{t('common.close')}</button>
      </div>
    </ExpressionPanel>}
    {info && <ConversationInfo revision={revision} row={row} userId={userId} refresh={refresh} onClose={() => setInfo(false)} leave={() => { setInfo(false); back(); }} />}
    {search && <MessageSearch conv={row.id} onClose={() => setSearch(false)} open={message => { setSearch(false); jump(message); }} />}
    {forward && <ForwardDialog rows={rows} source={row.id} ids={forward} close={() => setForward(undefined)}
      sent={() => { setForward(undefined); setSelection([]); history.reload(); void refresh(); }} />}
    {actionable && <ExpressionPanel title={t('chat.actions')} anchor={menuAnchor} widthRem={24} compact close={closeMenu}>
      <div data-sheet-scroll className="grid gap-1 p-3" aria-label={t('chat.actions')}>
        {!actionable.archived && !actionable.recalled_at &&
          (moreReactions ? <EmojiPicker reaction select={emoji => { closeMenu(); void react(actionable, emoji); }} />
            : <ReactionShortcuts react={emoji => { closeMenu(); void react(actionable, emoji); }} more={() => setMoreReactions(true)} />)}
        {!moreReactions && <>
          {posting && !actionable.recalled_at && <button className={actionButton} onClick={() => { setReply(actionable); setMenu(null); if (target) latest(actionable); }}>{t('chat.reply')}</button>}
          {!actionable.recalled_at && actionable.body && <button className={actionButton} onClick={() => {
            closeMenu();
            void guard(() => navigator.clipboard.writeText(actionable.body));
          }}>{t('chat.copy')}</button>}
          {editAllowed && actionable.body && <button className={actionButton} onClick={() => {
            closeMenu();
            setEditing(actionable);
          }}>{t('chat.edit')}</button>}
          {editAllowed && <button className={actionButton} onClick={() => {
            closeMenu();
            void (async () => { if (await showConfirm(t('chat.confirmRecall'))) await guard(() => chatApi.recall(actionable.id)); })();
          }}>{t('chat.recall')}</button>}
          {!actionable.recalled_at && !['call', 'system'].includes(actionable.kind) && <>
            <button type="button" className={actionButton} onClick={() => { closeMenu(); setForward([actionable.id]); }}>{t('chat.forward')}</button>
            <button type="button" className={actionButton} onClick={() => { closeMenu(); setSelection([actionable.id]); }}>{t('chat.selectMessage')}</button>
            <button type="button" className={actionButton} onClick={() => {
              closeMenu();
              void guard(async () => chatBasicsApi.forward(row.id, (await chatBasicsApi.saved()).id, [actionable.id]));
            }}>{t('chat.saveMessage')}</button>
          </>}
          {pinAdmin && !actionable.recalled_at && <button className={actionButton} onClick={() => {
            closeMenu();
            void guard(() => chatBasicsApi.pin(row.id, actionable.id, !pins.includes(actionable.id)));
          }}>{t(pins.includes(actionable.id) ? 'chat.unpinMessage' : 'chat.pinMessage')}</button>}
          {actionable.sender_id === userId && Boolean(actionable.read_count) && <p className="px-2 py-1 text-xs [overflow-wrap:anywhere]">
            {t('chat.seenCount', { n: actionable.read_count! })}
            {actionable.read_by?.length ? <span className="block">{actionable.read_by.map(person => person.name).join(', ')}</span> : null}
          </p>}
        </>}
      </div>
    </ExpressionPanel>}
  </section>;
}
