import { ForwardDialog, conversationTitle } from './ChatBasics.tsx';
import { PollCard } from './ChatPoll.tsx';
import { VoicePlayer } from './ChatVoice.tsx';
import { ChatLinkCard } from './ChatLinkCard.tsx';
import type { CallMedia } from '../../services/chatCallProtocol.ts';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Info, MoreHorizontal, Phone, PhoneCall, Pin, Search, Video } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatApi, chatBasicsApi, chatBotApi, chatError, chatExpressionApi, type ChatConversation, type ChatMessage } from '../../services/chatApi.ts';
import { erpRecordUrl, parseErpRecordLink, recordTabs, type ErpRecordLink } from '../../services/deepLink.ts';
import { useChatRealtime } from '../../services/chatRealtime.ts';
import { fmtDate, fmtTime } from '../../utils/localeDate.ts';
import { BottomSheet } from '../common/BottomSheet.tsx';
import { showAlert, showConfirm, showPrompt } from '../common/dialogs.tsx';
import { Composer, actionButton, iconButton } from './Composer.tsx';
import { ExpressionPanel } from './ExpressionPicker.tsx';
import { EmojiPicker } from './EmojiPicker.tsx';
import { ReactionChips, ReactionShortcuts, StickerImage } from './MessageReactions.tsx';
import { ChatAvatar } from './ChatAvatar.tsx';
import { ChatMedia } from './ChatMedia.tsx';
import { ConversationInfo } from './ChatDialogs.tsx';
import { MessageSearch } from './MessageSearch.tsx';
import { mergeMessages, messageGroups, messageText } from './chatModel.ts';
import { VirtualMessages } from './VirtualMessages.tsx';
import type { ChatOutbox } from './useChatOutbox.ts';

const pageSize = 50;

function useHistory(conversation: string, revision: number, target: ChatMessage | null, lastMessage?: string) {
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

function MessageQuote({ id, conversation, revision, loaded, open }: {
  id: string; conversation: string; revision: number; loaded?: ChatMessage; open: () => void;
}) {
  const t = useT();
  const [fetched, setFetched] = useState<{ message: ChatMessage; revision: number }>();
  const button = useRef<HTMLButtonElement>(null);
  const quote = loaded ?? (fetched?.message.id === id && fetched.revision === revision ? fetched.message : undefined);
  useEffect(() => {
    if (quote || !button.current) return;
    const controller = new AbortController();
    const load = () => {
      chatApi.message(id, controller.signal).then(message => {
        if (!controller.signal.aborted && message.conversation_id === conversation) setFetched({ message, revision });
      }).catch(() => {});
    };
    if (typeof IntersectionObserver === 'undefined') {
      load();
      return () => controller.abort();
    }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      load();
    });
    observer.observe(button.current);
    return () => { observer.disconnect(); controller.abort(); };
  }, [id, conversation, quote, revision]);

  return <button ref={button} type="button" className="mb-1 block min-h-10 w-full rounded-lg bg-white px-2 py-1 text-left text-xs text-slate-900" onClick={open}>
    {quote?.sender_name && <span className="block truncate font-semibold">{t('chat.replyTo', { name: quote.sender_name })}</span>}
    <span className="block truncate">{quote ? messageText(t, quote) || t('chat.attachment') : t('chat.quotedMessage')}</span>
  </button>;
}

function MessageBubble({ message, revision, avatar, mine, showName, startGroup, quoted, highlight, openMenu, openRecord, flash, callBack, react, selected, toggleSelection, members, canClosePoll }: {
  message: ChatMessage; revision: number; avatar?: string | null; mine: boolean; showName: boolean; startGroup: boolean; quoted?: ChatMessage;
  selected?: boolean; toggleSelection?: () => void; members: ChatConversation['members']; canClosePoll: boolean;
  highlight: boolean; openMenu: () => void; openRecord: (record: ErpRecordLink) => void; flash: (id: string) => void; callBack?: () => void; react: (emoji: string) => void;
}) {
  const t = useT();
  const [more, setMore] = useState(false);
  const toolbar = useRef<HTMLDivElement>(null);
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const cancel = () => { if (press.current) clearTimeout(press.current.timer); press.current = null; };
  useEffect(() => cancel, []);
  const external = !message.archived && !message.recalled_at && /https?:\/\/[^\s<>"']{1,2048}/i.exec(message.body)?.[0];
  const linked = message.erp_link;
  const parsed = linked && (!linked.code || (linked.type === 'production-plan-run' && !linked.planId))
    ? parseErpRecordLink(message.body) : undefined;
  const erp = parsed && parsed.type === linked?.type && parsed.id === linked.id ? { ...linked, ...parsed } : linked;
  if (message.kind === 'call') {
    const Icon = message.meta?.media === 'video' ? Video : Phone;
    return <div id={'chat-message-' + message.id} className="mx-auto my-2 flex w-fit max-w-full flex-wrap items-center gap-2 rounded-xl bg-slate-100 px-3 py-1 text-sm">
      <Icon size={17} className="shrink-0" /><span>{messageText(t, message)}</span>
      {callBack && <button type="button" className={actionButton} onClick={callBack}>{t('chat.callBack')}</button>}
    </div>;
  }
  if (message.kind === 'system') {
    return <div id={'chat-message-' + message.id} className="mx-auto my-2 w-fit max-w-full rounded-full bg-slate-100 px-3 py-1 text-center text-xs [overflow-wrap:anywhere]">
      {messageText(t, message)}
    </div>;
  }
  const canReact = !message.archived && !message.recalled_at;
  const sticker = message.kind === 'sticker' && !message.recalled_at ? message.sticker : null;
  const name = message.sender_name || t('chat.unnamed');
  const seen = Boolean(message.read_count);
  return <article id={'chat-message-' + message.id}
    className={'group relative flex min-w-0 items-end gap-1.5 ' + (mine ? 'justify-end ' : 'justify-start ') + (startGroup ? 'mt-3' : 'mt-1') + (selected ? ' rounded-lg bg-sky-100' : '')}
    onPointerDown={event => {
      if (event.pointerType === 'mouse' || (event.target as HTMLElement).closest('button,a')) return;
      cancel();
      press.current = { x: event.clientX, y: event.clientY, timer: setTimeout(openMenu, 520) };
    }}
    onPointerMove={event => { if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 8) cancel(); }}
    onPointerCancel={cancel} onPointerUp={cancel} onPointerLeave={cancel}
    onContextMenu={event => { if (!(event.target as HTMLElement).closest('a,button')) { event.preventDefault(); cancel(); openMenu(); } }}>
    {toggleSelection && <button type="button" aria-label={t('chat.selectMessage')} aria-pressed={!!selected}
      className={iconButton} onClick={toggleSelection}>{selected ? '✓' : '○'}</button>}
    {!mine && showName && <span className="mb-1 grid w-7 shrink-0 place-items-center text-xs font-semibold" aria-hidden="true">
      {startGroup && <ChatAvatar name={name} source={avatar} small />}
    </span>}
    {mine && !toggleSelection && <button type="button" className={iconButton + ' text-slate-600'} aria-label={t('chat.actions')} onClick={openMenu}><MoreHorizontal size={16} /></button>}
    <div className={'min-w-0 max-w-[72%] sm:max-w-[75%] ' + (message.kind === 'voice' ? ' w-64' : '') + (mine ? ' text-right' : '')}>
      {canReact && <div ref={toolbar} className={'absolute top-0 z-10 hidden -translate-y-[80%] max-w-full rounded-xl border border-slate-200 bg-white p-1 text-slate-900 shadow-md '
        + (mine ? 'right-0 ' : 'left-0 ') + (more ? 'md:block' : 'md:group-hover:block md:group-focus-within:block')}>
        <ReactionShortcuts react={react} more={() => setMore(true)} />
        {more && <ExpressionPanel title={t('chat.reactions')} close={() => setMore(false)} anchor={toolbar} alignEnd={mine}>
          <EmojiPicker reaction select={emoji => { setMore(false); react(emoji); }} />
        </ExpressionPanel>}
      </div>}
      <div className={'rounded-2xl text-left text-sm [overflow-wrap:anywhere] '
        + (sticker ? 'text-slate-900 ' : 'px-3 py-2 ' + (mine ? 'rounded-br-sm chat-chrome-fill text-white ' : 'rounded-bl-sm bg-slate-100 text-slate-900 '))
        + (highlight ? 'ring-2 ring-sky-500' : '')}>
        {!mine && ((showName && startGroup) || message.via_bot_id) && <p className="mb-0.5 text-xs font-bold">
          {name}{message.sender_retired && ' ' + t('chat.retired')}
          {message.via_bot_id && <span className="ml-1 rounded bg-slate-200 px-1 text-[0.6875rem]">{t('chat.botBadge')}</span>}
        </p>}
        {message.recalled_at ? <p className="italic">{t('chat.recalled')}</p> : <>
          {message.forwarded_from && <p className="mb-1 text-xs font-semibold">
            {t('chat.forwardedFrom', { name: message.forwarded_from.sender_name ?? t('chat.unnamed') })}
          </p>}
          {message.reply_to_id && <MessageQuote id={message.reply_to_id} conversation={message.conversation_id} revision={revision}
            loaded={quoted} open={() => flash(message.reply_to_id!)} />}
          {message.body && <p className="whitespace-pre-wrap">{message.body.split(/(https?:\/\/[^\s<>]+)/g).map((part, index) =>
            index % 2 ? <a key={index} className="underline" href={part} target="_blank" rel="noopener noreferrer">{part}</a> : part
          )}</p>}
          {erp && Object.hasOwn(recordTabs, erp.type) && <a href={erpRecordUrl(erp)}
            className="my-1 flex min-h-10 flex-col justify-center rounded-lg bg-white px-2 py-1 text-xs text-slate-900"
            onClick={event => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              openRecord(erp);
            }}><span className="font-semibold">{t(`chat.${erp.type}`)}</span><span className="truncate">{erp.code || erp.id}</span></a>}
          {sticker && <StickerImage key={sticker.id} id={sticker.id} emoji={sticker.emoji} />}
          {external && <ChatLinkCard id={message.id} url={external} />}
          {message.poll && <PollCard message={message} members={members} canClose={canClosePoll} />}
          {message.attachments?.map(file => message.kind === 'voice'
            ? <VoicePlayer key={file.id} file={file} waveform={message.meta?.waveform} />
            : <ChatMedia key={file.id} file={file} />)}
          {message.reply_markup?.inline_keyboard.map((buttons, index) => <div key={index} className="mt-1 flex flex-wrap gap-1">
            {buttons.map((button, position) => (
              button.url && /^https?:\/\//i.test(button.url)
                ? <a key={position} className={actionButton + ' inline-flex min-w-0 max-w-full items-center bg-white'}
                  href={button.url} target="_blank" rel="noopener noreferrer">{button.text}</a>
                : button.callback_data && !message.archived
                  ? <button key={position} type="button" className={actionButton + ' min-w-0 max-w-full bg-white'}
                    onClick={event => {
                      const element = event.currentTarget;
                      element.disabled = true;
                      void chatBotApi.callback(message.id, button.callback_data)
                        .catch(error => showAlert(chatError(t, error))).finally(() => { element.disabled = false; });
                    }}>{button.text}</button>
                  : null
            ))}
          </div>)}
        </>}
        <div className="mt-0.5 flex flex-wrap items-center justify-end gap-x-1.5 text-xs">
          {message.archived && <span>{t('chat.archived')}</span>}
          {message.edited_at && !message.recalled_at && <span>{t('chat.edited')}</span>}
          <time dateTime={message.created_at}>{fmtTime(message.created_at)}</time>
          {mine && <span title={seen ? (message.read_by?.map(person => person.name).join(', ') || t('chat.seenCount', { n: message.read_count! })) : t('chat.sent')}
            aria-label={seen ? t('chat.seenCount', { n: message.read_count! }) : t('chat.sent')}>{seen ? '✓✓' : '✓'}</span>}
        </div>
      </div>
      {canReact && !!message.reactions?.length && <ReactionChips id={message.id} values={message.reactions} react={react} />}
    </div>
    {!mine && !toggleSelection && <button type="button" className={iconButton + ' text-slate-600'} aria-label={t('chat.actions')} onClick={openMenu}><MoreHorizontal size={16} /></button>}
  </article>;
}

export function ConversationPane({ row, rows, userId, revision, target, back, latest, initialReply, jump, refresh, outbox, openRecord, startCall }: {
  row: ChatConversation; rows: ChatConversation[]; userId: string; revision: number; target: ChatMessage | null; back: () => void; latest: (reply?: ChatMessage) => void; initialReply: ChatMessage | null;
  jump: (message: ChatMessage) => void; refresh: () => Promise<void>; outbox: ChatOutbox; startCall: (media: CallMedia) => void; openRecord: (record: ErpRecordLink) => void;
}) {
  const t = useT();
  const history = useHistory(row.id, revision, target, row.last_message?.id);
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
  const dial = row.kind === 'direct' && row.member_count === 2 && row.callable_phone && /^[+][1-9][0-9]{1,14}$/.test(row.callable_phone) ? row.callable_phone : null;
  const names = typing.map(id => row.members.find(person => person.id === id)?.name).filter(Boolean).join(', ');

  return <section className="flex h-full min-h-0 min-w-0 flex-col bg-white" aria-label={conversationTitle(t, row)}>
    <header className="flex shrink-0 items-center gap-1 border-b border-slate-200 bg-slate-50 px-1 py-1 pt-[max(0.25rem,env(safe-area-inset-top))] sm:px-3">
      <button type="button" className={iconButton + ' md:hidden'} aria-label={t('chat.back')} onClick={back}><ArrowLeft size={20} /></button>
      {row.avatar_attachment_id && <ChatAvatar name={row.title || ''} attachmentId={row.avatar_attachment_id} small />}
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-sm font-bold sm:text-base">{conversationTitle(t, row)}</h2>
        <p className="truncate text-xs text-slate-600">{row.kind === 'direct' ? (row.members.some(person => person.id !== userId && person.retired) ? t('chat.retired') : t('chat.direct')) : row.kind === 'saved' ? '' : t('chat.memberCount', { n: row.member_count })}</p>
      </div>
      {canCall && <>
        <button type="button" className={iconButton} title={t('chat.callAudio')} aria-label={t('chat.callAudio')} onClick={() => startCall('audio')}><Phone size={18} /></button>
        <button type="button" className={iconButton} title={t('chat.callVideo')} aria-label={t('chat.callVideo')} onClick={() => startCall('video')}><Video size={18} /></button>
      </>}
      {dial && <a className={iconButton} title={t('chat.callTelephone')} aria-label={t('chat.callTelephone')} href={'tel:' + dial}
        onClick={event => { if (window.npcDesktop?.dial) { event.preventDefault(); window.npcDesktop.dial(dial); } }}><PhoneCall size={18} /></a>}
      <button type="button" className={iconButton} aria-label={t('chat.searchMessages')} onClick={() => setSearch(true)}><Search size={18} /></button>
      <button type="button" className={iconButton} aria-label={t('chat.conversationInfo')} onClick={() => setInfo(true)}><Info size={18} /></button>
    </header>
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
    <div ref={history.timeline} className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-3 sm:px-4 [overflow-anchor:none]" onScroll={event => {
      const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
      const bottom = scrollHeight - scrollTop - clientHeight < 80;
      history.atBottom.current = bottom;
      setNearBottom(bottom);
      if (scrollTop <= 48 && !history.olderError) void history.loadOlder();
    }}>
      <div>
        <div className="flex justify-center pt-2">
          {history.ready && history.hasOlder && <button className={actionButton} disabled={history.olderBusy} onClick={() => void history.loadOlder()}>
            {t(history.olderBusy ? 'chat.loading' : 'chat.older')}
          </button>}
        </div>
        {history.error != null || history.olderError != null ? <div className="space-y-1 py-2 text-center text-sm" role="alert">
          <p>{chatError(t, history.error ?? history.olderError)}</p>
          <button type="button" className={actionButton} onClick={history.olderError ? () => void history.loadOlder() : history.reload}>{t('chat.retry')}</button>
        </div> : !history.ready || !messages.length ? <p className="p-4 text-center text-sm text-slate-600">{t(history.ready ? 'chat.noMessages' : 'chat.loading')}</p> : null}
        <VirtualMessages rows={messages} timeline={history.timeline} atBottom={history.atBottom} targetId={target?.id} reveal={revealedMessage}
          render={({ message, newDay, newGroup }) => <>
          {newDay && <div className="my-3 text-center text-xs"><time className="rounded-full bg-slate-100 px-2.5 py-1">{fmtDate(message.created_at)}</time></div>}
          <MessageBubble message={message} revision={revision} avatar={message.sender_id ? memberById.get(message.sender_id)?.avatar : undefined} mine={message.sender_id === userId} startGroup={newGroup} showName={row.kind !== 'direct' || !!message.sender_retired}
            quoted={message.reply_to_id ? byId.get(message.reply_to_id) : undefined} highlight={(revealedMessage?.id ?? target?.id) === message.id}
            callBack={canCall && message.meta?.media ? () => startCall(message.meta!.media!) : undefined}
            selected={selection.includes(message.id)} toggleSelection={selection.length && !message.recalled_at &&
              !['system', 'call'].includes(message.kind) ? () => toggle(message.id) : undefined}
            members={row.members} canClosePoll={pinAdmin || message.sender_id === userId}
            openMenu={() => setMenu(message.id)} react={emoji => void react(message, emoji)} flash={flash} openRecord={openRecord} />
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
    {!target && posting && <Composer row={row} userId={userId} hasBots={row.members.some(person => person.is_bot && !person.retired)} group={row.kind !== 'direct'} reply={reply} cancelReply={() => setReply(null)}
      send={(body, files, expression) => { history.jumpBottom(); outbox.send(row.id, body, files, reply?.id, expression); setReply(null); }} />}
    {info && <ConversationInfo row={row} userId={userId} refresh={refresh} onClose={() => setInfo(false)} leave={() => { setInfo(false); back(); }} />}
    {search && <MessageSearch conv={row.id} onClose={() => setSearch(false)} open={message => { setSearch(false); jump(message); }} />}
    {forward && <ForwardDialog rows={rows} source={row.id} ids={forward} close={() => setForward(undefined)}
      sent={() => { setForward(undefined); setSelection([]); history.reload(); void refresh(); }} />}
    {actionable && <BottomSheet desktop="center" onClose={closeMenu} panelClass="max-h-[85dvh] overflow-y-auto overscroll-contain rounded-t-2xl bg-white pb-[env(safe-area-inset-bottom)] text-slate-900 md:w-[min(24rem,95vw)] md:rounded-2xl">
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
            void (async () => {
              const body = await showPrompt(t('chat.edit'), { defaultValue: actionable.body, multiline: true, validate: value => Array.from(value).length > 4000 ? t('chat.invalid') : null });
              if (body !== null && body.trim() && body !== actionable.body) await guard(() => chatApi.edit(actionable.id, body, parseErpRecordLink(body) ?? null));
            })();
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
        <button className={actionButton} onClick={closeMenu}>{t('common.close')}</button>
      </div>
    </BottomSheet>}
  </section>;
}
