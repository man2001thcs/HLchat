import { VoiceRecorder } from './ChatVoice.tsx';
import { CreatePoll } from './ChatPoll.tsx';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { BarChart3, Camera, FileText, Image, Paperclip, Send, Smile, X } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatApi, chatBotApi, chatError, type ChatBotCommands, type ChatMessage, type ChatExpression, type ChatConversation } from '../../services/chatApi.ts';
import { parseErpRecordLink } from '../../services/deepLink.ts';
import { ExpressionPanel, ExpressionPicker } from './ExpressionPicker.tsx';
import { messageText } from './chatModel.ts';
import { showAlert } from '../common/dialogs.tsx';

export const iconButton = 'inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full hover:bg-slate-100 sm:min-h-10 sm:min-w-10';
export const field = 'min-h-[44px] w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm';
export const actionButton = 'min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm font-semibold hover:bg-slate-100 disabled:opacity-50';

const attachmentTile = 'flex min-h-16 min-w-0 flex-col items-center justify-center gap-1 rounded-lg border border-slate-200 p-2 text-center text-xs font-semibold hover:bg-slate-100';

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
  const composer = useRef<HTMLDivElement>(null);
  const attachmentAnchor = useRef<HTMLButtonElement>(null);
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
  const addDroppedFiles = useRef(addFiles);
  addDroppedFiles.current = addFiles;
  useEffect(() => {
    const pane = composer.current?.closest('[data-chat-pane]');
    const dragOver = (event: Event) => {
      const transfer = (event as DragEvent).dataTransfer;
      if (transfer?.types.includes('Files') && composer.current?.offsetWidth) event.preventDefault();
    };
    const drop = (event: Event) => {
      const transfer = (event as DragEvent).dataTransfer;
      if (!transfer?.files.length || !composer.current?.offsetWidth) return;
      event.preventDefault();
      addDroppedFiles.current(Array.from(transfer.files));
    };
    pane?.addEventListener('dragover', dragOver);
    pane?.addEventListener('drop', drop);
    return () => {
      pane?.removeEventListener('dragover', dragOver);
      pane?.removeEventListener('drop', drop);
    };
  }, []);
  const chooseFile = (mode: 'media' | 'file' | 'camera') => {
    const picker = fileInput.current;
    if (!picker) return;
    picker.accept = mode === 'media' ? 'image/*,video/*' : mode === 'camera' ? 'image/*' : '';
    picker.multiple = mode !== 'camera';
    if (mode === 'camera') picker.setAttribute('capture', 'environment');
    else picker.removeAttribute('capture');
    setAttachmentMenu(false);
    picker.click();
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
  return <><form onSubmit={submit} onPaste={event => {
    if (!event.clipboardData.files.length) return;
    event.preventDefault();
    addFiles(Array.from(event.clipboardData.files));
  }} className="shrink-0 bg-slate-50 px-2 pt-1 pb-[max(0.625rem,env(safe-area-inset-bottom))] sm:px-4">
    <div ref={composer} data-chat-composer className="rounded-xl border border-slate-200 bg-white p-1.5 shadow-sm sm:p-2">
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
      {reply && <div className="mb-1 flex items-center gap-2 rounded-lg border-l-2 border-[var(--app-chrome)] bg-slate-100 pl-2 text-xs">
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
        <button ref={attachmentAnchor} type="button" className={iconButton} aria-label={t('chat.attachment')} aria-expanded={attachmentMenu} onClick={() => { setPickerOpen(false); setAttachmentMenu(value => !value); }}><Paperclip size={18} /></button>
        <input ref={fileInput} className="hidden" type="file" multiple onChange={event => {
          const selected = [...(event.target.files || [])];
          event.target.value = '';
          addFiles(selected);
        }} />
        <textarea ref={input} rows={1} maxLength={4096} value={body} onChange={event => { setCursor(event.target.selectionStart); update(event.target.value); }}
          onSelect={event => { setCursor(event.currentTarget.selectionStart); selection.current = { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd }; }}
          placeholder={t('chat.compose')} aria-label={t('chat.compose')} className="min-h-10 w-full min-w-0 max-h-32 resize-none rounded-lg bg-transparent px-2 py-2.5 text-sm [field-sizing:content]"
          onKeyDown={event => {
            if (matchMedia('(min-width: 768px)').matches && event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              submit();
            }
          }} />
        <div ref={expressionAnchor} className="relative shrink-0">
          <button type="button" className={iconButton} aria-label={t('chat.expressionPicker')} aria-expanded={pickerOpen}
            onPointerDown={event => { if (event.pointerType === 'mouse') event.preventDefault(); }}
            onClick={() => {
              if (!pickerOpen && input.current) {
                selection.current = { start: input.current.selectionStart, end: input.current.selectionEnd };
                if (!matchMedia('(min-width: 768px)').matches) input.current.blur();
              }
              setAttachmentMenu(false);
              setPickerOpen(value => !value);
            }}><Smile size={18} /></button>
          {pickerOpen && <ExpressionPicker bar={composer} anchor={expressionAnchor} close={() => setPickerOpen(false)} emoji={insertEmoji}
            sticker={stickerId => { send('', [], { stickerId }); setPickerOpen(false); }}
            gif={gifToken => { send('', [], { gifToken }); setPickerOpen(false); }}
            uploadGif={file => { addFiles([file]); setPickerOpen(false); }} />}
        </div>
        {body.trim() || files.length ? <button type="submit" className={iconButton + ' chat-chrome-fill text-white'}
          aria-label={t('chat.send')} title={t('chat.send')}><Send size={18} /></button>
          : <VoiceRecorder send={(file, waveform) => send('', [file], { waveform })} />}
      </div>
    </div>
  </form>
    {attachmentMenu && <ExpressionPanel title={t('chat.attachment')} anchor={attachmentAnchor} bar={composer}
      widthRem={20} compact close={() => setAttachmentMenu(false)}>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" className={attachmentTile} onClick={() => chooseFile('media')}><Image size={20} />{t('chat.contentMedia')}</button>
        <button type="button" className={attachmentTile} onClick={() => chooseFile('file')}><FileText size={20} />{t('chat.contentFiles')}</button>
        {['group', 'department', 'channel'].includes(row.kind) && <button type="button" className={attachmentTile}
          onClick={() => { setAttachmentMenu(false); setPoll(true); }}><BarChart3 size={20} />{t('chat.poll')}</button>}
        <button type="button" className={attachmentTile + ' md:hidden'} onClick={() => chooseFile('camera')}><Camera size={20} />{t('chat.capturePhoto')}</button>
      </div>
    </ExpressionPanel>}
    {poll && <CreatePoll close={() => setPoll(false)} send={poll => send('', [], { poll })} />}
  </>;
}
