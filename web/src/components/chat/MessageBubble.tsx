import { useEffect, useRef, useState } from 'react';
import { Info, MoreHorizontal, Phone, Video } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatApi, chatBotApi, chatError, type ChatConversation, type ChatMessage } from '../../services/chatApi.ts';
import { erpRecordUrl, parseErpRecordLink, recordTabs, type ErpRecordLink } from '../../services/deepLink.ts';
import { fmtTime } from '../../utils/localeDate.ts';
import { showAlert } from '../common/dialogs.tsx';
import { actionButton, iconButton } from './Composer.tsx';
import { ChatAvatar } from './ChatAvatar.tsx';
import { ChatLinkCard } from './ChatLinkCard.tsx';
import { ChatMedia } from './ChatMedia.tsx';
import { PollCard } from './ChatPoll.tsx';
import { VoicePlayer } from './ChatVoice.tsx';
import { EmojiPicker } from './EmojiPicker.tsx';
import { ExpressionPanel } from './ExpressionPicker.tsx';
import { ReactionChips, ReactionShortcuts, StickerImage } from './MessageReactions.tsx';
import { messageText } from './chatModel.ts';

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

export function MessageBubble({ message, revision, avatar, mine, startGroup, quoted, highlight, openMenu, openRecord, flash, callBack, react, selected, toggleSelection, members, canClosePoll }: {
  message: ChatMessage; revision: number; avatar?: string | null; mine: boolean; startGroup: boolean; quoted?: ChatMessage;
  selected?: boolean; toggleSelection?: () => void; members: ChatConversation['members']; canClosePoll: boolean;
  highlight: boolean; openMenu: (anchor: HTMLElement) => void; openRecord: (record: ErpRecordLink) => void; flash: (id: string) => void; callBack?: () => void; react: (emoji: string) => void;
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
    return <div id={'chat-message-' + message.id} className="mx-auto my-2 flex w-fit max-w-full flex-wrap items-center gap-2 rounded-full bg-slate-100 px-3 py-1 text-xs">
      <Icon size={17} className="shrink-0" /><span>{messageText(t, message)}</span>
      {callBack && <button type="button" className="min-h-11 rounded-full px-2 text-xs font-semibold hover:bg-slate-200" onClick={callBack}>{t('chat.callBack')}</button>}
    </div>;
  }
  if (message.kind === 'system') {
    return <div id={'chat-message-' + message.id} className="mx-auto my-2 flex w-fit max-w-full items-center gap-2 rounded-full bg-slate-100 px-3 py-1 text-center text-xs [overflow-wrap:anywhere]">
      <Info size={15} className="shrink-0" aria-hidden="true" />{messageText(t, message)}
    </div>;
  }
  const canReact = !message.archived && !message.recalled_at;
  const sticker = message.kind === 'sticker' && !message.recalled_at ? message.sticker : null;
  const name = message.sender_name || t('chat.unnamed');
  const seen = Boolean(message.read_count);
  return <article id={'chat-message-' + message.id}
    className={'group relative flex min-w-0 items-start gap-1.5 ' + (mine ? 'justify-end ' : 'justify-start ') + (startGroup ? 'mt-3' : 'mt-1') + (selected ? ' rounded-lg bg-sky-100' : '')}
    onPointerDown={event => {
      if (event.pointerType === 'mouse' || (event.target as HTMLElement).closest('button,a')) return;
      cancel();
      const anchor = event.currentTarget;
      press.current = { x: event.clientX, y: event.clientY, timer: setTimeout(() => openMenu(anchor), 520) };
    }}
    onPointerMove={event => { if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 8) cancel(); }}
    onPointerCancel={cancel} onPointerUp={cancel} onPointerLeave={cancel}
    onContextMenu={event => { if (!(event.target as HTMLElement).closest('a,button')) { event.preventDefault(); cancel(); openMenu(event.currentTarget); } }}>
    {toggleSelection && <button type="button" aria-label={t('chat.selectMessage')} aria-pressed={!!selected}
      className={iconButton} onClick={toggleSelection}>{selected ? '✓' : '○'}</button>}
    {!mine && <span className="mt-0.5 grid w-7 shrink-0 place-items-center text-xs font-semibold" aria-hidden="true">
      {startGroup && <ChatAvatar id={message.sender_id ?? undefined} name={name} source={avatar} small />}
    </span>}
    {mine && !toggleSelection && <button type="button" className={iconButton + ' self-end text-slate-600'} aria-label={t('chat.actions')} onClick={event => openMenu(event.currentTarget)}><MoreHorizontal size={16} /></button>}
    <div className={'min-w-0 max-w-[78%] sm:max-w-[72%] ' + (message.kind === 'voice' ? ' w-64' : '') + (mine ? ' text-right' : '')}>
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
        {!mine && (startGroup || message.via_bot_id) && <p className="mb-0.5 text-xs font-bold">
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
                ? <a key={position} className={actionButton + ' inline-flex min-w-0 max-w-full items-center bg-white text-slate-900'}
                  href={button.url} target="_blank" rel="noopener noreferrer">{button.text}</a>
                : button.callback_data && !message.archived
                  ? <button key={position} type="button" className={actionButton + ' min-w-0 max-w-full bg-white text-slate-900'}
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
    {!mine && !toggleSelection && <button type="button" className={iconButton + ' self-end text-slate-600'} aria-label={t('chat.actions')} onClick={event => openMenu(event.currentTarget)}><MoreHorizontal size={16} /></button>}
  </article>;
}
