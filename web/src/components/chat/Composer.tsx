import { VoiceRecorder } from './ChatVoice.tsx';
import { CreatePoll } from './ChatPoll.tsx';
import { BottomSheet } from '../common/BottomSheet.tsx';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Paperclip, Send, Smile, X } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatApi, chatBotApi, chatError, type ChatBotCommands, type ChatMessage, type ChatExpression, type ChatConversation } from '../../services/chatApi.ts';
import { parseErpRecordLink } from '../../services/deepLink.ts';
import { ExpressionPicker } from './ExpressionPicker.tsx';
import { messageText } from './chatModel.ts';
import { showAlert } from '../common/dialogs.tsx';

export const iconButton = 'inline-flex min-h-10 min-w-10 shrink-0 items-center justify-center rounded-lg hover:bg-slate-100';
export const field = 'min-h-10 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm';
export const actionButton = 'min-h-10 rounded-lg border border-slate-300 px-3 text-sm font-semibold hover:bg-slate-100 disabled:opacity-50';

export function Composer({ row, userId, hasBots, group, reply, cancelReply, send }: {
  row: ChatConversation; userId: string; hasBots: boolean; group: boolean; reply: ChatMessage | null; cancelReply: () => void;
  send: (body: string, files: File[], expression?: ChatExpression) => void;
}) {
  const t = useT();
  const conversation = row.id;
  const [body, setBody] = useState(row.draft ?? '');
  const [mentions, setMentions] = useState<{ id: string; label: string }[]>([]);
  const [cursor, setCursor] = useState(0);
  const [attachmentMenu, setAttachmentMenu] = useState(false);
  const [poll, setPoll] = useState(false);
  const draft = useRef(row.draft ?? '');
  const dirty = useRef(false);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const persisted = useRef<Promise<unknown>>(Promise.resolve());
  const fileInput = useRef<HTMLInputElement>(null);
  const persist = () => {
    clearTimeout(draftTimer.current);
    if (!dirty.current) return;
    const value = draft.current;
    persisted.current = persisted.current.catch(() => undefined).then(() => chatApi.me(conversation, { draft: value }))
      .then(() => { if (draft.current === value) dirty.current = false; })
      .catch(() => undefined);
  };
  useEffect(() => () => persist(), [conversation]);
  useEffect(() => {
    if (dirty.current || (row.draft ?? '') === draft.current) return;
    draft.current = row.draft ?? '';
    setBody(draft.current);
    setMentions([]);
    setCursor(0);
  }, [row.draft]);
  const setDraft = (value: string) => {
    setBody(value);
    draft.current = value;
    dirty.current = true;
    clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(persist, 500);
  };
  const mention = /(?:^|\s)@([^\s@]{0,50})$/.exec(body.slice(0, cursor));
  const matchingMembers = !mention ? [] : row.members.filter(person => person.id !== userId && !person.retired &&
    person.name.toLocaleLowerCase().includes(mention[1].toLocaleLowerCase())).slice(0, 7);
  const all = !!mention && row.kind === 'group' && row.role === 'admin' && 'all'.startsWith(mention[1].toLowerCase());
  const insertMention = (label: string, id?: string) => {
    if (!mention) return;
    const start = cursor - mention[1].length - 1;
    const next = body.slice(0, start) + label + ' ' + body.slice(cursor);
    if (Array.from(next).length > 4096) return;
    update(next);
    if (id) setMentions(previous => [...previous.filter(person => person.id !== id), { id, label }]);
    const end = start + label.length + 1;
    setCursor(end);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(end, end); });
  };
  const [bots, setBots] = useState<ChatBotCommands[]>([]);
  const searching = hasBots && /^\/[a-z0-9_]*$/i.test(body);
  useEffect(() => {
    if (!searching) return;
    const controller = new AbortController();
    void chatBotApi.commands(conversation, controller.signal).then(commands => {
      if (!controller.signal.aborted) setBots(commands);
    }).catch(() => {});
    return () => controller.abort();
  }, [conversation, searching]);
  const suggestions = searching ? bots.flatMap(bot => bot.commands.map(item => ({
    ...item, label: '/' + item.command + (group ? '@' + bot.username : ''),
  }))).filter(item => item.label.toLowerCase().startsWith(body.toLowerCase())).slice(0, 12) : [];
  const [files, setFiles] = useState<File[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const expressionAnchor = useRef<HTMLDivElement>(null);
  const selection = useRef<{ start: number; end: number } | null>(null);
  const insertEmoji = (glyph: string) => {
    const { start, end } = selection.current ?? { start: body.length, end: body.length };
    const next = body.slice(0, start) + glyph + body.slice(end);
    if (next.length > 4000) return;
    update(next);
    selection.current = { start: start + glyph.length, end: start + glyph.length };
    requestAnimationFrame(() => {
      if (matchMedia('(min-width: 768px)').matches) input.current?.focus();
      input.current?.setSelectionRange(start + glyph.length, start + glyph.length);
    });
  };
  const addFiles = (selected: File[]) => {
    if (files.length + selected.length > 10 || selected.some(file => {
      const animation = /\.(gif|mp4)$/i.test(file.name) || ['image/gif', 'video/mp4'].includes(file.type);
      return !file.size || file.size > (animation ? 8 : 50) * 1024 * 1024;
    })) {
      void showAlert(chatError(t, new Error('CHAT_INVALID')) + ' ' + t('chat.fileLimits') + ' ' + t('chat.gifUploadLimit'));
      return;
    }
    setFiles([...files, ...selected]);
  };
  const typingAt = useRef(0);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (reply && matchMedia('(min-width: 768px)').matches) input.current?.focus(); }, [reply]);
  const update = (value: string) => {
    setDraft(value);
    if (value.trim() && Date.now() - typingAt.current >= 3100) {
      typingAt.current = Date.now();
      void chatApi.typing(conversation).catch(() => {});
    }
  };
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!body.trim() && !files.length) return;
    if (Array.from(body).length > 4000) { void showAlert(t('chat.invalid')); return; }
    send(body, files, { mentionIds: mentions.filter(person => body.includes(person.label)).map(person => person.id) });
    setDraft('');
    persist();
    setMentions([]);
    setFiles([]);
    setPickerOpen(false);
  };

  const record = parseErpRecordLink(body);
  return <><form onSubmit={submit} className="shrink-0 border-t border-slate-200 bg-white px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-3">
    {(all || !!matchingMembers.length) && <ul className="mb-1 max-h-36 overflow-y-auto rounded-lg border border-slate-200" aria-label={t('chat.mentionSuggestions')}>
      {all && <li><button type="button" className="min-h-10 w-full px-2 text-left text-sm hover:bg-slate-100" onClick={() => insertMention('@all')}>@all</button></li>}
      {matchingMembers.map(person => <li key={person.id}><button type="button" className="min-h-10 w-full px-2 text-left text-sm hover:bg-slate-100 [overflow-wrap:anywhere]"
        onClick={() => insertMention('@' + person.name, person.id)}>{person.name}</button></li>)}
    </ul>}
    {!!suggestions.length && <ul aria-label={t('chat.botCommands')} className="mb-1 max-h-36 overflow-y-auto rounded-lg border border-slate-200">
      {suggestions.map(item => <li key={item.label}>
        <button type="button" className="min-h-10 w-full px-2 py-1 text-left text-sm hover:bg-slate-100 [overflow-wrap:anywhere]"
          onClick={() => { update(item.label + ' '); input.current?.focus(); }}>
          <span className="font-semibold">{item.label}</span> <span className="text-xs text-slate-600">{item.description}</span>
        </button>
      </li>)}
    </ul>}
    {reply && <div className="mb-1 flex items-center gap-2 rounded-lg bg-slate-100 pl-2 text-xs">
      <span className="min-w-0 flex-1 truncate">{t('chat.replyTo', { name: reply.sender_name ?? '' })} · {messageText(t, reply) || t('chat.attachment')}</span>
      <button type="button" className={iconButton} aria-label={t('common.cancel')} onClick={cancelReply}><X size={16} /></button>
    </div>}
    {!!files.length && <ul className="mb-2 max-h-24 overflow-y-auto text-xs">{files.map((file, index) =>
      <li key={index} className="flex items-center gap-2"><span className="min-w-0 flex-1 truncate">{file.name}</span>
        <button type="button" className={iconButton} aria-label={t('chat.removeFile', { name: file.name })} onClick={() => setFiles(files.filter((_, i) => i !== index))}><X size={16} /></button>
      </li>)}</ul>}
    {record && <div className="mb-1 truncate rounded-lg bg-slate-100 px-2 py-1 text-xs">
      {t(`chat.${record.type}`)} · {record.code || record.id}
    </div>}
    <div className="flex min-w-0 items-end gap-1">
      <button type="button" className={iconButton} aria-label={t('chat.attachment')} onClick={() => setAttachmentMenu(true)}><Paperclip size={18} /></button>
      <input ref={fileInput} className="hidden" type="file" multiple onChange={event => {
        const selected = [...(event.target.files || [])];
        event.target.value = '';
        addFiles(selected);
      }} />
      <div ref={expressionAnchor} className="relative shrink-0">
        <button type="button" className={iconButton} aria-label={t('chat.expressionPicker')} aria-expanded={pickerOpen}
          onPointerDown={event => { if (event.pointerType === 'mouse') event.preventDefault(); }}
          onClick={() => {
            if (!pickerOpen && input.current) {
              selection.current = { start: input.current.selectionStart, end: input.current.selectionEnd };
              if (!matchMedia('(min-width: 768px)').matches) input.current.blur();
            }
            setPickerOpen(value => !value);
          }}><Smile size={18} /></button>
        {pickerOpen && <ExpressionPicker anchor={expressionAnchor} close={() => setPickerOpen(false)} emoji={insertEmoji}
          sticker={stickerId => { send('', [], { stickerId }); setPickerOpen(false); }}
          gif={gifToken => { send('', [], { gifToken }); setPickerOpen(false); }}
          uploadGif={file => { addFiles([file]); setPickerOpen(false); }} />}
      </div>
      <textarea ref={input} rows={1} maxLength={4096} value={body} onChange={event => { setCursor(event.target.selectionStart); update(event.target.value); }}
        onSelect={event => { setCursor(event.currentTarget.selectionStart); selection.current = { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd }; }}
        placeholder={t('chat.compose')} aria-label={t('chat.compose')} className={field + ' max-h-32 resize-none [field-sizing:content]'}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            submit();
          }
        }} />
      <VoiceRecorder send={(file, waveform) => send('', [file], { waveform })} />
      <button type="submit" className={iconButton + ' chat-chrome-fill text-white disabled:opacity-50'}
        aria-label={t('chat.send')} disabled={!body.trim() && !files.length}><Send size={18} /></button>
    </div>
  </form>
    {attachmentMenu && <BottomSheet desktop="center" onClose={() => setAttachmentMenu(false)} panelClass="bg-white p-3">
      <div className="grid gap-2">
        <button type="button" className={actionButton} onClick={() => { setAttachmentMenu(false); fileInput.current?.click(); }}>{t('chat.attachment')}</button>
        {['group', 'department', 'channel'].includes(row.kind) && <button type="button" className={actionButton}
          onClick={() => { setAttachmentMenu(false); setPoll(true); }}>{t('chat.poll')}</button>}
        <button type="button" className={actionButton} onClick={() => setAttachmentMenu(false)}>{t('common.close')}</button>
      </div>
    </BottomSheet>}
    {poll && <CreatePoll close={() => setPoll(false)} send={poll => send('', [], { poll })} />}
  </>;
}
